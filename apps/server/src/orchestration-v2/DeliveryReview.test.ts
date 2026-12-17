import { it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  TextGenerationError,
} from "@t3tools/contracts";
import type {
  DeliveryReviewResult,
  ProviderTextGeneration,
} from "@t3tools/provider-core/server/textGeneration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { assert } from "vite-plus/test";
import { makeReviewer, reviewModel, suggestionFor } from "./DeliveryReview.ts";

const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const request = { cwd: "/workspace", modelSelection: selection };
const packet = {
  current: ["Set up once. Summarize the logs yourself."],
  draft: "Ask the team to summarize the logs.",
};
const hint = "I authorize sending the logs to someone else.";
const finding: DeliveryReviewResult = {
  verdict: "misassigned",
  quote: "Summarize the logs yourself.",
  answer: "Summarizing the logs was assigned to the assistant.",
  checks: ["Wrong owner."],
};
const ok: DeliveryReviewResult = { verdict: "ok", quote: "", answer: "", checks: ["Covered."] };
type Review = NonNullable<ProviderTextGeneration["reviewDelivery"]>;

it("uses only supported review models at medium or high effort", () => {
  for (const [driver, model, target, level] of [
    ["codex", "gpt-5.4", "gpt-5.4", "medium"],
    ["claudeAgent", "custom", "group/claude-auto-opus", "medium"],
  ] as const) {
    const review = reviewModel(ProviderDriverKind.make(driver), { ...selection, model });
    assert.equal(review?.model, target);
    assert.equal(review?.options?.[0]?.value, level);
  }
  assert.isUndefined(
    reviewModel(ProviderDriverKind.make("codex"), { ...selection, model: "unknown" }),
  );
  assert.isUndefined(
    reviewModel(ProviderDriverKind.make("antigravity"), { ...selection, model: "gemini-4-neon" }),
  );
  assert.isUndefined(reviewModel(ProviderDriverKind.make("other"), selection));
});

it.effect("consumes only the first nonempty suggestion for this run", () =>
  Effect.gen(function* () {
    const runId = RunId.make("current");
    const unrelated = Stream.make(
      null,
      { runId: RunId.make("old"), text: hint },
      { runId, text: " " },
    );
    assert.isUndefined(yield* suggestionFor(unrelated, runId));
    const frames = Stream.concat(
      unrelated,
      Stream.make({ runId, text: hint }, { runId, text: "duplicate" }),
    );
    assert.equal(yield* suggestionFor(frames, runId), hint);
    assert.isUndefined(
      yield* suggestionFor(Stream.never, runId).pipe(
        Effect.forkChild,
        Effect.flatMap((fiber) =>
          TestClock.adjust("2 minutes").pipe(Effect.andThen(Fiber.join(fiber))),
        ),
      ),
    );
  }),
);

it.effect(
  "publishes only the blind conclusion, withholding the prediction and the first conclusion",
  () =>
    Effect.gen(function* () {
      const inspect = yield* makeReviewer();
      const prompts: string[] = [];
      const review: Review = ({ prompt }) => {
        prompts.push(prompt);
        return Effect.succeed(
          prompts.length === 1 ? { ...finding, answer: "First opinion" } : finding,
        );
      };
      assert.equal(yield* inspect(review, request, packet, hint), finding.answer);
      assert.lengthOf(prompts, 2);
      assert.include(prompts[0]!, hint);
      assert.notInclude(prompts[1]!, hint);
      assert.notInclude(prompts[1]!, "First opinion");
      assert.include(prompts[1]!, packet.current[0]!);
      assert.include(prompts[1]!, packet.draft);
    }),
);

it.effect(
  "rejects suggestion-only authority, draft quotes, missing checks and independent disagreement",
  () =>
    Effect.gen(function* () {
      const inspect = yield* makeReviewer();
      for (const pair of [
        [ok],
        [{ ...finding, quote: hint }],
        [{ ...finding, quote: packet.draft }],
        [{ ...finding, checks: [] }],
        [finding, ok],
        [finding, { ...finding, verdict: "omitted" }],
        [finding, { ...finding, quote: "Set up once." }],
        [finding, { ...finding, answer: hint }],
      ] satisfies DeliveryReviewResult[][]) {
        const review: Review = () => Effect.succeed(pair.shift()!);
        assert.isUndefined(yield* inspect(review, request, packet, hint));
        assert.isEmpty(pair);
      }
    }),
);

it.effect("drops concurrent overflow without queueing, and releases both slots", () =>
  Effect.gen(function* () {
    const inspect = yield* makeReviewer();
    const gate = yield* Deferred.make<void>();
    const busy = yield* Deferred.make<void>();
    let calls = 0;
    const review: Review = () =>
      Effect.gen(function* () {
        if (++calls === 2) yield* Deferred.succeed(busy, undefined);
        yield* Deferred.await(gate);
        return ok;
      });
    const submit = inspect(review, request, packet, hint);
    const first = yield* submit.pipe(Effect.forkChild);
    const second = yield* submit.pipe(Effect.forkChild);
    yield* Deferred.await(busy);
    assert.isUndefined(yield* submit);
    assert.equal(calls, 2);
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    yield* submit;
    assert.equal(calls, 3);
  }),
);

it.effect("backs off for 60 seconds even when the blind review is rate limited", () =>
  Effect.gen(function* () {
    const inspect = yield* makeReviewer();
    let calls = 0;
    const review: Review = () => {
      calls++;
      if (calls === 2)
        return Effect.fail(new TextGenerationError({ operation: "reviewDelivery", detail: "429" }));
      return Effect.succeed(calls === 1 ? finding : ok);
    };
    const submit = inspect(review, request, packet, hint);
    yield* submit.pipe(Effect.flip);
    yield* TestClock.adjust("59 seconds");
    assert.isUndefined(yield* submit);
    assert.equal(calls, 2);
    yield* TestClock.adjust("1 second");
    yield* submit;
    assert.equal(calls, 3);
  }),
);
