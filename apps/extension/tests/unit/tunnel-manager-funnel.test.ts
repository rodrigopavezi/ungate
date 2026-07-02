import { afterEach, describe, expect, it, vi } from 'vitest';

type ExecFileCallback = (error: NodeJS.ErrnoException | null, stdout?: string) => void;

const mocks = vi.hoisted(() => {
	return {
		execFileMock: vi.fn<(bin: string, args: string[], callback: ExecFileCallback) => void>(),
		spawnMock: vi.fn(),
		existsSyncMock: vi.fn(() => false),
		mutateMock: vi.fn((mutator: (state: unknown) => unknown) => Promise.resolve(mutator({ tunnel: {} }))),
		readMock: vi.fn(() => ({ clients: {} })),
		hasLiveClientsMock: vi.fn(() => true)
	};
});

vi.mock('node:child_process', () => {
	return {
		spawn: mocks.spawnMock,
		execFile: mocks.execFileMock
	};
});

vi.mock('node:fs', async (importOriginal) => {
	const original = await importOriginal<typeof import('node:fs')>();

	return {
		...original,
		existsSync: mocks.existsSyncMock
	};
});

vi.mock('../../src/runtime-state', () => {
	return {
		RuntimeStateStore: {
			mutate: mocks.mutateMock,
			read: mocks.readMock,
			hasLiveClients: mocks.hasLiveClientsMock
		}
	};
});

import { TunnelManager } from '../../src/tunnel-manager';

interface FakeChild {
	child: {
		stdout: { on: ReturnType<typeof vi.fn> };
		stderr: { on: ReturnType<typeof vi.fn> };
		on: ReturnType<typeof vi.fn>;
		kill: ReturnType<typeof vi.fn>;
		killed: boolean;
		exitCode: number | null;
	};
	kill: ReturnType<typeof vi.fn>;
	emitStdout: (line: string) => void;
	emitStderr: (line: string) => void;
}

function createFakeChild(): FakeChild {
	const stdoutHandlers: Record<string, (data: Buffer) => void> = {};
	const stderrHandlers: Record<string, (data: Buffer) => void> = {};
	const kill = vi.fn();

	const child = {
		stdout: {
			on: vi.fn((event: string, cb: (data: Buffer) => void) => {
				stdoutHandlers[event] = cb;
			})
		},
		stderr: {
			on: vi.fn((event: string, cb: (data: Buffer) => void) => {
				stderrHandlers[event] = cb;
			})
		},
		on: vi.fn(),
		kill,
		killed: false,
		exitCode: null as number | null
	};

	child.on.mockImplementation(() => child);

	return {
		child,
		kill,
		emitStdout: (line: string) => stdoutHandlers.data?.(Buffer.from(line)),
		emitStderr: (line: string) => stderrHandlers.data?.(Buffer.from(line))
	};
}

function createManager(): TunnelManager {
	return new TunnelManager(
		'window-a',
		() => true,
		() => {},
		() => {}
	);
}

describe('TunnelManager Tailscale Funnel', () => {
	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	it('reports an error when the Tailscale CLI is not installed', async () => {
		mocks.execFileMock.mockImplementation((_bin, _args, callback) => {
			const error = new Error('spawn tailscale ENOENT') as NodeJS.ErrnoException;
			error.code = 'ENOENT';
			callback(error);
		});

		const manager = createManager();

		await manager.start(47821);

		const state = manager.getState();
		expect(state.status).toBe('error');
		expect(state.error).toContain('Tailscale CLI not found');
		expect(mocks.spawnMock).not.toHaveBeenCalled();
	});

	it('reports an error when Tailscale is not connected', async () => {
		mocks.execFileMock.mockImplementation((_bin, _args, callback) => {
			callback(null, JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: '' } }));
		});

		const manager = createManager();

		await manager.start(47821);

		const state = manager.getState();
		expect(state.status).toBe('error');
		expect(state.error).toContain('not connected');
		expect(state.error).toContain('tailscale up');
		expect(mocks.spawnMock).not.toHaveBeenCalled();
	});

	it('transitions to running with the funnel URL parsed from output', async () => {
		mocks.execFileMock.mockImplementation((_bin, _args, callback) => {
			callback(null, JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-box.tailnet-xyz.ts.net.' } }));
		});

		const fake = createFakeChild();
		mocks.spawnMock.mockReturnValue(fake.child);

		const manager = createManager();

		await manager.start(47821);

		fake.emitStdout('2026-07-02 funnel is live: https://my-box.tailnet-xyz.ts.net/');

		const state = manager.getState();
		expect(state.status).toBe('running');
		expect(state.url).toBe('https://my-box.tailnet-xyz.ts.net');
		expect(mocks.spawnMock).toHaveBeenCalledWith('tailscale', ['funnel', '--yes', '47821']);
	});

	it('falls back to the DNSName URL when no URL is emitted before the timeout', async () => {
		vi.useFakeTimers();

		mocks.execFileMock.mockImplementation((_bin, _args, callback) => {
			callback(null, JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-box.tailnet-xyz.ts.net.' } }));
		});

		const fake = createFakeChild();
		mocks.spawnMock.mockReturnValue(fake.child);

		const manager = createManager();

		await manager.start(47821);

		expect(manager.getState().status).toBe('starting');

		await vi.advanceTimersByTimeAsync(15000);

		const state = manager.getState();
		expect(state.status).toBe('running');
		expect(state.url).toBe('https://my-box.tailnet-xyz.ts.net');
	});

	it('kills the funnel child and reports stopped on stop()', async () => {
		mocks.execFileMock.mockImplementation((_bin, _args, callback) => {
			callback(null, JSON.stringify({ BackendState: 'Running', Self: { DNSName: 'my-box.tailnet-xyz.ts.net.' } }));
		});

		const fake = createFakeChild();
		mocks.spawnMock.mockReturnValue(fake.child);

		const manager = createManager();

		await manager.start(47821);
		fake.emitStdout('https://my-box.tailnet-xyz.ts.net/');

		expect(manager.getState().status).toBe('running');

		manager.stop();

		expect(fake.kill).toHaveBeenCalled();
		expect(manager.getState().status).toBe('stopped');
	});
});
