// src/lib/project-alias.ts
import path from "node:path";
import { ProjectAliasError } from "./models.js";

export const PROJECT_ALIAS_ENV = "AI_CORTEX_PROJECT_ALIAS";

function requireAbsolute(value: string): void {
	if (!path.isAbsolute(value)) {
		throw new ProjectAliasError(
			`${PROJECT_ALIAS_ENV} paths must be absolute (got "${value}")`,
		);
	}
}

export function parseProjectAlias(
	raw: string | undefined,
): [key: string, target: string][] {
	if (raw === undefined || raw.trim() === "") return [];

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new ProjectAliasError(`${PROJECT_ALIAS_ENV} is not valid JSON: ${message}`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new ProjectAliasError(
			`${PROJECT_ALIAS_ENV} must be a JSON object that maps a folder path to a project path`,
		);
	}

	const pairs: [string, string][] = [];
	for (const [key, target] of Object.entries(parsed)) {
		if (typeof target !== "string") {
			throw new ProjectAliasError(
				`${PROJECT_ALIAS_ENV} must be a JSON object that maps a folder path to a project path`,
			);
		}
		requireAbsolute(key);
		requireAbsolute(target);
		pairs.push([key, target]);
	}
	return pairs;
}

export function formatAliasHookNotice(err: ProjectAliasError): string {
	return `ai-cortex: ${err.message}. The project alias is wrong, so project memories are not available.`;
}
