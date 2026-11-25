// Run only this package's VM-free tests against published dependencies.
import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: ["test/**/*.test.ts"],
		environment: "node",
		env: { PI_OFFLINE: "1" },
		testTimeout: 30000,
	},
});
