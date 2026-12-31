# Contributing

Thanks for your interest in improving agenttui.

## Tests

1. Install dependencies: `npm install`.
2. Run the non-interactive suite:

   ```bash
   npm test
   ```

The suite covers status resolution, name-only fuzzy filtering, log tailing, tag escaping, and CLI validation. Interactive TUI checks still need a terminal.

## Notes

- The fuzzy matcher is intentionally lightweight and dependency-free. It matches agent names only.
- Keep changes focused. Update README or owl docs when behavior changes.

