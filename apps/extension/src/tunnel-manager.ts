import { execFile, spawn, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';

import { RuntimeStateStore } from './runtime-state';
import { config } from './runtime-state/config';

import type { LogEntry, TunnelState } from '@ungate/shared/frontend';

const FUNNEL_URL_TIMEOUT_MS = 15000;
const URL_RE = /(https:\/\/[^\s]+?\.ts\.net)\/?/i;

function resolveTailscaleBinary(): string {
	const override = process.env.UNGATE_TAILSCALE_BIN;

	if (override && fs.existsSync(override)) {
		return override;
	}

	let candidates: string[];

	if (process.platform === 'darwin') {
		candidates = [
			'/usr/local/bin/tailscale',
			'/opt/homebrew/bin/tailscale',
			'/Applications/Tailscale.app/Contents/MacOS/Tailscale'
		];
	} else if (process.platform === 'win32') {
		candidates = ['C:\\Program Files\\Tailscale\\tailscale.exe', 'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'];
	} else {
		candidates = ['/usr/bin/tailscale', '/usr/local/bin/tailscale'];
	}

	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}

	return 'tailscale';
}

export class TunnelManager {
	private funnel: ChildProcess | null = null;
	private state: TunnelState = { status: 'stopped', url: null, error: null };
	private readonly windowId: string;
	private autoStopTimer: NodeJS.Timeout | null = null;
	private urlTimeout: NodeJS.Timeout | null = null;
	private urlEmitted = false;

	constructor(
		windowId: string,
		private readonly isExtensionHostActive: () => boolean,
		private readonly onStateChange: (state: TunnelState) => void,
		private readonly onLog: (entry: LogEntry) => void
	) {
		this.windowId = windowId;
	}

	getState(): TunnelState {
		return { ...this.state };
	}

	async start(port: number): Promise<void> {
		if (this.state.status === 'running') {
			return;
		}

		if (this.funnel) {
			this.funnel.kill();
			this.funnel = null;
		}

		this.setState({ status: 'starting', url: null, error: null });

		const check = await this.preflight();

		if (!check.ok) {
			this.onLog({ timestamp: Date.now(), level: 'error', message: check.error });
			this.setState({ status: 'error', url: null, error: check.error });

			return;
		}

		this.spawnFunnel(port, check.dnsName);
		this.scheduleAutoStop();
	}

	stop(): void {
		if (this.autoStopTimer) {
			clearInterval(this.autoStopTimer);
			this.autoStopTimer = null;
		}

		if (this.urlTimeout) {
			clearTimeout(this.urlTimeout);
			this.urlTimeout = null;
		}

		if (this.funnel) {
			this.funnel.kill();
			this.funnel = null;
		}

		this.setState({ status: 'stopped', url: null, error: null });
	}

	async restart(port: number): Promise<void> {
		this.stop();
		await this.start(port);
	}

	private async preflight(): Promise<{ ok: true; dnsName: string | null } | { ok: false; error: string }> {
		const binary = resolveTailscaleBinary();

		const result = await new Promise<{ err: NodeJS.ErrnoException | null; stdout: string }>((resolve) => {
			execFile(binary, ['status', '--json'], (err, out) => {
				resolve({ err: err as NodeJS.ErrnoException | null, stdout: out ?? '' });
			});
		});

		if (result.err) {
			if (result.err.code === 'ENOENT') {
				return {
					ok: false,
					error:
						'Tailscale CLI not found. Install Tailscale (https://tailscale.com/download), sign in, and enable Funnel for your tailnet.'
				};
			}

			return { ok: false, error: `Failed to query Tailscale status: ${result.err.message}` };
		}

		const stdout = result.stdout;

		let parsed: { BackendState?: string; Self?: { DNSName?: string } };

		try {
			parsed = JSON.parse(stdout);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);

			return { ok: false, error: `Failed to query Tailscale status: ${message}` };
		}

		const backendState = parsed.BackendState;

		if (backendState !== 'Running') {
			return {
				ok: false,
				error: `Tailscale is not connected (state: ${backendState}). Run \`tailscale up\` and try again.`
			};
		}

		const rawDnsName = parsed.Self?.DNSName ?? null;
		const dnsName = rawDnsName ? rawDnsName.replace(/\.$/, '') : null;

		return { ok: true, dnsName };
	}

	private spawnFunnel(port: number, dnsName: string | null): void {
		this.urlEmitted = false;

		const child = spawn(resolveTailscaleBinary(), ['funnel', '--yes', String(port)]);
		this.funnel = child;

		const emitUrl = (url: string): void => {
			this.urlEmitted = true;
			this.setState({ status: 'running', url, error: null });
			this.onLog({ timestamp: Date.now(), level: 'info', message: `Funnel URL: ${url}` });
			this.scheduleAutoStop();

			if (this.urlTimeout) {
				clearTimeout(this.urlTimeout);
				this.urlTimeout = null;
			}
		};

		const handleChunk = (data: Buffer): void => {
			const lines = data
				.toString()
				.split('\n')
				.map((line) => line.trim())
				.filter((line) => line);

			for (const line of lines) {
				this.onLog({ timestamp: Date.now(), level: 'info', message: line });

				if (this.urlEmitted) {
					continue;
				}

				const match = URL_RE.exec(line);

				if (match) {
					emitUrl(match[1].replace(/\/$/, ''));
				}
			}
		};

		child.stdout?.on('data', handleChunk);
		child.stderr?.on('data', handleChunk);

		this.urlTimeout = setTimeout(() => {
			this.urlTimeout = null;

			if (!this.urlEmitted && this.funnel === child && child.exitCode === null && dnsName) {
				emitUrl(`https://${dnsName}`);
			}
		}, FUNNEL_URL_TIMEOUT_MS);

		child.on('error', (err) => {
			const message = err.message;
			this.onLog({ timestamp: Date.now(), level: 'error', message: `Funnel error: ${message}` });
			this.setState({ status: 'error', url: null, error: message });
		});

		child.on('exit', (code, signal) => {
			this.onLog({ timestamp: Date.now(), level: 'warn', message: `Funnel exited code=${code} signal=${signal}` });

			if (this.urlTimeout) {
				clearTimeout(this.urlTimeout);
				this.urlTimeout = null;
			}

			const wasStarting = this.state.status === 'starting';

			if (this.state.status !== 'stopped') {
				const next: TunnelState = wasStarting
					? { status: 'error', url: null, error: `Tailscale funnel exited before it was ready (code=${code})` }
					: { status: 'stopped', url: null, error: null };

				this.setState(next);
			}

			this.funnel = null;
		});
	}

	private setState(next: TunnelState): void {
		this.state = next;
		void this.persistTunnelState(next).catch(() => {});
	}

	private async persistTunnelState(next: TunnelState): Promise<void> {
		await RuntimeStateStore.mutate((current) => {
			current.tunnel.status = next.status;
			current.tunnel.url = next.url;
			current.tunnel.lastSeenAt = Date.now();
			current.tunnel.lastError = next.error;
			current.tunnel.ownerWindowId = this.windowId;

			return current;
		});
		this.onStateChange(next);
	}

	private scheduleAutoStop(): void {
		if (this.autoStopTimer) {
			return;
		}

		this.autoStopTimer = setInterval(() => {
			const runtimeState = RuntimeStateStore.read();
			const hasLiveClientsOnDisk = RuntimeStateStore.hasLiveClients(runtimeState);

			if (!hasLiveClientsOnDisk && !this.isExtensionHostActive()) {
				this.stop();
			}
		}, config.tunnelManager.autoStopCheckIntervalMs);
	}
}
