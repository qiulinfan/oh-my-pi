// Import-free: the CLI entry reads it before the profile bootstrap, and `env.ts` loads `.env` files at init.
/** Windows GUI children exchange terminal protocol bytes over pipes, bypassing ConPTY's APC filtering. */
export function isGuiPipeTransport(): boolean {
	return (
		process.platform === "win32" &&
		process.env.OMP_GUI_TRANSPORT === "pipe" &&
		Number(process.env.OMP_GUI_SERVER_PID) === process.ppid
	);
}
