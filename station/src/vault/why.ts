// Why a vault decision (an app's answer to a request, a sign-in's from its card) is refused: its words with their code
// (ops/notice-code.ts `Coded`), which the route sends as `error` and `errorCode` (plan §8.2). A refusal a person
// causes (the request ended meanwhile, not theirs to decide) is a catalog key's, said in the station's language until
// the route says it in its requester's (`render(why.code, lang)`); a protocol's, which a current app never causes,
// keeps its English as the cause beside the generic code of the answer's status (409: every decision route's).
import { type Coded, CodedRefusal, code, coded, genericCode } from "../ops/notice-code.ts";

export type Why = Coded;

/// A person's refusal: `key`'s words (it takes no values).
export const keyed = (key: string): Why => coded(code(key));

/// A protocol's refusal: its English as the cause.
export const cause = (text: string, status = 409): Why => ({ text, code: genericCode(status) });

const ENDED = new Set(["granted", "denied", "expired", "withdrawn"]);

/// A request decided already (`the request is <status>`), by its status.
export const requestIs = (status: string): Why => (ENDED.has(status) ? keyed(`station.refused.request.${status}`) : cause(`the request is ${status}`));

/// A thrown refusal as a why: its code, else its words as a protocol's cause.
export const whyOf = (e: CodedRefusal): Why => (e.errorCode !== undefined ? { text: e.message, code: e.errorCode } : cause(e.message));

/// `w` as the words of a thrown refusal, its code with them (`whyOf` takes it back).
export const thrown = <T extends CodedRefusal>(make: new (message: string, opts: { errorCode: Coded["code"] }) => T, w: Why): T => new make(w.text, { errorCode: w.code });

/// The words of `w`, or null.
export const textOf = (w: Why | null): string | null => (w === null ? null : w.text);

/// Whether a decision's result is its refusal (else what it made).
export const isWhy = (v: unknown): v is Why => v !== null && typeof v === "object" && typeof (v as Why).text === "string" && typeof (v as Why).code === "object";
