#!/bin/sh
# Shows active Tailscale Funnel configuration

if ! command -v tailscale >/dev/null 2>&1; then
	echo "tailscale CLI not found"
	exit 0
fi

tailscale funnel status

pids=$(pgrep -f "tailscale funnel" 2>/dev/null)
if [ -n "$pids" ]; then
	echo
	echo "Foreground funnel processes:"
	for pid in $pids; do
		echo "  PID $pid"
	done
fi
