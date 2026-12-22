/** A fixed operation label, never the command, its arguments, output or an inferred business result.
 * Accept only whole foreground invocations. Shell chains, switches and arbitrary scripts stay generic. */
export function classifyCheck(input: Record<string, unknown>) {
  if (input.run_in_background || typeof input.command !== "string") return;
  const command = input.command.trim();
  if (/^(?:(?:npm|pnpm|yarn)(?: run)? test|node --test|pytest|python3? -m pytest|cargo test|go test \.\/\.\.\.)$/.test(command)) return "test";
  if (/^(?:(?:npm|pnpm|yarn) run typecheck|tsc --noEmit)$/.test(command)) return "typecheck";
  if (/^(?:(?:npm|pnpm|yarn) run build|cargo build|go build)$/.test(command)) return "build";
  if (/^(?:npm|pnpm|yarn) run lint$/.test(command)) return "lint";
}
