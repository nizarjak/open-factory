/**
 * JSON Schema documents for the definition file format, generated from this server's own
 * validators (schema.ts). The format is Warp's v1alpha1 and the document names match the ones
 * Warp serves, but the documents themselves are produced here, not copied from Warp.
 */
import { z } from 'zod';
import * as s from './schema.js';

export const SCHEMA_VERSION = 'v1alpha1';

const SOURCES: Record<string, z.ZodType> = {
  'factory.schema.json': s.factorySchema, 'agent.schema.json': s.agentSchema, 'automation.schema.json': s.automationSchema,
  'runner.schema.json': s.runnerSchema, 'scorer.schema.json': s.scorerSchema, 'webhook.schema.json': s.webhookSchema,
  'benchmark_suite.schema.json': s.benchmarkSuiteSchema, 'benchmark_suite_task.schema.json': s.benchmarkTaskSchema,
  'self_improvement_agent.schema.json': s.selfImprovementAgentSchema,
};

/** Which file each document describes, for catalogs. */
export const SCHEMA_FILES: Record<string, string> = {
  'factory.schema.json': 'factory.yaml', 'agent.schema.json': 'agents/<name>/agent.md (frontmatter)', 'automation.schema.json': 'automations/<name>/automation.md (frontmatter)',
  'runner.schema.json': 'runners/<name>.yaml', 'scorer.schema.json': 'scorers/<name>/scorer.md (frontmatter)', 'webhook.schema.json': 'webhooks/<name>.yaml',
  'benchmark_suite.schema.json': 'benchmarks/<suite>/suite.yaml', 'benchmark_suite_task.schema.json': 'benchmarks/<suite>/tasks/<task>.yaml',
  'self_improvement_agent.schema.json': 'self-improvement/agent.md (frontmatter)',
};

let cache: Record<string, Record<string, unknown>> | undefined;

/** Every schema document, keyed by file name (which is also its `$id`). */
export function schemaDocuments(): Record<string, Record<string, unknown>> {
  return (cache ??= Object.fromEntries(Object.entries(SOURCES).map(([name, schema]) => [name, { $id: name, ...(z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as object) }])));
}
