import { defineWorkersConfig } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig({
	test: {
		poolOptions: {
			workers: {
				wrangler: { configPath: './wrangler.jsonc' },
				// The specs describe ordered, stateful flows (bootstrap register →
				// put → delete → change-password), so tests share storage instead
				// of being reset between each `it`.
				isolatedStorage: false,
			},
		},
	},
});
