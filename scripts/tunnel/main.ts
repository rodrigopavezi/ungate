// Requires Tailscale installed, logged in, and Funnel enabled for this device.
import { spawn } from 'node:child_process';

const port = process.argv[2] ?? process.env.PORT ?? '4783';

const child = spawn('tailscale', ['funnel', '--yes', String(port)], {
	stdio: ['inherit', 'pipe', 'pipe']
});

const urlPattern = /https:\/\/[^\s]+\.ts\.net/i;

const printLines = (chunk: Buffer) => {
	for (const line of chunk.toString().split('\n')) {
		if (line.length === 0) {
			continue;
		}
		const match = urlPattern.exec(line);
		console.log(match ? `[tunnel] URL: ${match[0]}` : `[tunnel] ${line}`);
	}
};

child.stdout.on('data', printLines);
child.stderr.on('data', printLines);

child.on('error', (error: Error) => {
	console.error(`[tunnel] error: ${error.message}`);
	process.exit(1);
});

child.on('exit', (code: number | null) => {
	if (code !== null && code !== 0) {
		console.error(`[tunnel] exited with code ${code}`);
		process.exit(code);
	}
});
