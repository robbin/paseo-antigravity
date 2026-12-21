import { z } from "zod";

export const SwarmMemberPhaseSchema = z.enum(["working", "waiting", "stopped", "killed", "unknown"]);
export type SwarmMemberPhase = z.infer<typeof SwarmMemberPhaseSchema>;

export const SwarmMemberSchema = z.object({
  name: z.string(),
  conversationId: z.string(),
  role: z.string().optional(),
  model: z.string().optional(),
  desiredState: z.string().optional(),
  workspaceMode: z.string().optional(),
  workspace: z.string().optional(),
  phase: SwarmMemberPhaseSchema,
  killed: z.boolean(),
  lastReadSeq: z.number().int().nonnegative().optional(),
  task: z.string().optional(),
});
export type SwarmMember = z.infer<typeof SwarmMemberSchema>;

export const SwarmPlanThreadSchema = z.object({
  id: z.string(),
  title: z.string(),
  goal: z.string(),
  tasks: z.array(z.string()),
});
export type SwarmPlanThread = z.infer<typeof SwarmPlanThreadSchema>;

export const SwarmPlanSchema = z.object({
  goal: z.object({ title: z.string(), line: z.string() }),
  tasks: z.record(z.string(), z.string()),
  threads: z.array(SwarmPlanThreadSchema),
});
export type SwarmPlan = z.infer<typeof SwarmPlanSchema>;
