import { type LanguageServicePlugin } from '@volar/language-service';
import type * as vscode from 'vscode-languageserver';
import { register as registerConfigurationSupport } from './features/configurations.js';
import { register as registerEditorFeaturesSupport } from './features/editorFeatures.js';
import { register as registerFileSystemSupport } from './features/fileSystem.js';
import { register as registerFileWatcher } from './features/fileWatcher.js';
import { register as registerLanguageFeatures } from './features/languageFeatures.js';
import { register as registerTextDocumentRegistry } from './features/textDocuments.js';
import { register as registerWorkspaceFolderRegistry } from './features/workspaceFolders.js';
import type {
	ExperimentalFeatures,
	LanguageServerEnvironment,
	LanguageServerProject,
	LanguageServerState,
	StartupTaskOptions,
	StartupTaskPhase,
} from './types.js';

interface StartupTaskRegistration {
	task: () => Promise<void> | void;
	options: StartupTaskOptions;
}

export function createServerBase(connection: vscode.Connection, env: LanguageServerEnvironment) {
	const onInitializeCallbacks: ((serverCapabilities: vscode.ServerCapabilities<ExperimentalFeatures>) => void)[] = [];
	const onInitializedCallbacks: (() => void)[] = [];
	const startupTasks: StartupTaskRegistration[] = [];
	const startedTaskRegistrations = new WeakSet<StartupTaskRegistration>();
	let initializePhaseRan = false;
	let initializedPhaseRan = false;
	const state: LanguageServerState = {
		env,
		connection,
		initializeParams: undefined! as vscode.InitializeParams,
		project: undefined! as LanguageServerProject,
		languageServicePlugins: undefined! as LanguageServicePlugin[],
		onInitialize(callback: (serverCapabilities: vscode.ServerCapabilities<ExperimentalFeatures>) => void) {
			onInitializeCallbacks.push(callback);
		},
		onInitialized(callback: () => void) {
			onInitializedCallbacks.push(callback);
		},
		registerStartupTask(task: () => Promise<void> | void, options?: StartupTaskOptions) {
			const registration: StartupTaskRegistration = {
				task,
				options: options ?? {},
			};
			startupTasks.push(registration);
			const phase = registration.options.phase ?? 'initialized';
			if ((phase === 'initialize' && initializePhaseRan) || (phase === 'initialized' && initializedPhaseRan)) {
				void runStartupTask(registration);
			}
		},
	};
	const configurations = registerConfigurationSupport(state);
	const editorFeatures = registerEditorFeaturesSupport(state);
	const documents = registerTextDocumentRegistry(state);
	const workspaceFolders = registerWorkspaceFolderRegistry(state);
	const fileWatcher = registerFileWatcher(state);
	const languageFeatures = registerLanguageFeatures(state, documents, configurations);
	const fileSystem = registerFileSystemSupport(documents, fileWatcher);
	const server = {
		...state,
		get initializeParams() {
			return state.initializeParams;
		},
		get project() {
			return state.project;
		},
		get languageServicePlugins() {
			return state.languageServicePlugins;
		},
		initialize(
			params: vscode.InitializeParams,
			project: LanguageServerProject,
			languageServicePlugins: LanguageServicePlugin[],
		): vscode.InitializeResult<ExperimentalFeatures> {
			state.initializeParams = params;
			state.project = project;
			state.languageServicePlugins = languageServicePlugins;
			const serverCapabilities: vscode.ServerCapabilities<ExperimentalFeatures> = {};
			onInitializeCallbacks.forEach(cb => cb(serverCapabilities));
			initializePhaseRan = true;
			void runStartupTasks('initialize');
			return { capabilities: serverCapabilities };
		},
		initialized() {
			initializedPhaseRan = true;
			void runStartupTasks('initialized');
			onInitializedCallbacks.forEach(cb => cb());
			state.project.setup(server);
		},
		shutdown() {
			state.project.reload();
		},
		configurations,
		editorFeatures,
		documents,
		workspaceFolders,
		fileWatcher,
		languageFeatures,
		fileSystem,
	};

	return server;

	async function runStartupTasks(phase: StartupTaskPhase) {
		for (const registration of startupTasks) {
			if ((registration.options.phase ?? 'initialized') !== phase) {
				continue;
			}
			await runStartupTask(registration);
		}
	}

	async function runStartupTask(registration: StartupTaskRegistration) {
		if (startedTaskRegistrations.has(registration)) {
			return;
		}
		startedTaskRegistrations.add(registration);

		const progressOptions = registration.options.progress;
		const progress = progressOptions
			? await createProgressWithRetry(connection, progressOptions)
			: undefined;
		if (progress && progressOptions) {
			progress.begin(progressOptions.title, undefined, progressOptions.message, progressOptions.cancellable);
		}

		try {
			await registration.task();
		}
		catch (error) {
			const taskName = registration.options.name ?? 'startup task';
			const message = error instanceof Error ? error.message : String(error);
			connection.console.warn(`[volar] ${taskName} failed: ${message}`);
		}
		finally {
			progress?.done();
		}
	}
}

async function createProgressWithRetry(
	connection: vscode.Connection,
	options: NonNullable<StartupTaskOptions['progress']>,
) {
	const retryIntervalMs = Math.max(10, options.retryIntervalMs ?? 50);
	const deadline = Date.now() + Math.max(0, options.createTimeoutMs ?? 2_000);
	while (true) {
		try {
			return await connection.window.createWorkDoneProgress();
		}
		catch {
			if (Date.now() >= deadline) {
				return undefined;
			}
			await sleep(retryIntervalMs);
		}
	}
}

function sleep(ms: number) {
	return new Promise<void>(resolve => setTimeout(resolve, ms));
}
