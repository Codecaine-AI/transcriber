// The one runner of each Server build script: BunRuntime.runMain, which reports a failure on
// stderr and exits 1. A program that finishes with a number exits with that code.
import { BunRuntime } from "@effect/platform-bun";
import { Effect, Exit } from "effect";
import { defaultTeardown, type Teardown } from "effect/Runtime";

const teardown: Teardown = (exit, onExit) =>
  Exit.isSuccess(exit) && typeof exit.value === "number"
    ? onExit(exit.value)
    : defaultTeardown(exit, onExit);

export const runScript = <A, E>(program: Effect.Effect<A, E>) =>
  BunRuntime.runMain(program, { teardown });
