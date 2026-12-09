import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const DEFAULT_ACCOUNT_ID = "default";
export const DEFAULT_ACCOUNT_NAME = "Default";

/** One slug per shadow home directory under accounts/: never allow path escape. */
export const ACCOUNT_ID_PATTERN = /^[a-z0-9-]+$/;
export const MAX_ACCOUNT_NAME_LENGTH = 64;
export const MAX_ACCOUNT_ID_LENGTH = 64;

export const accountSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
});

export type Account = z.output<typeof accountSchema>;

export const accountsList = defineRpc({
  name: "accounts.list",
  input: z.object({}),
  output: z.object({
    active: z.string(),
    accounts: z.array(accountSchema),
    /** False on Windows where agy keeps a single sign-in per Windows user. */
    multiAccount: z.boolean(),
  }),
});

export const accountsSetActive = defineRpc({
  name: "accounts.set-active",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ active: z.string() }),
});

export const accountsAdd = defineRpc({
  name: "accounts.add",
  input: z.object({ name: z.string().min(1) }),
  output: accountSchema,
});

export const accountsRemove = defineRpc({
  name: "accounts.remove",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({ removed: z.string(), active: z.string() }),
});

export const accountsSignIn = defineRpc({
  name: "accounts.sign-in",
  input: z.object({ id: z.string().min(1) }),
  output: z.object({
    launched: z.boolean(),
    host: z.string(),
    command: z.string(),
  }),
});
