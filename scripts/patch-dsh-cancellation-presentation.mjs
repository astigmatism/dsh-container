#!/usr/bin/env node

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_TARGET = "/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js";
const PATCH_MARKER = "dsh-cancellation-presentation-v2";

function replaceOnce(source, before, after, description) {
  const first = source.indexOf(before);
  if (first < 0) throw new Error(`cannot patch ${description}: expected source was not found`);
  if (source.indexOf(before, first + before.length) >= 0) {
    throw new Error(`cannot patch ${description}: expected source was not unique`);
  }
  return `${source.slice(0, first)}${after}${source.slice(first + before.length)}`;
}

/** Convert one structured turn cancellation cause into stable, display-safe UI data. */
export function cancellationPresentation(reason) {
  function safeDetail(value) {
    if (typeof value === "string") return value.trim();
    if (value instanceof Error && value.message.trim() !== "") return value.message.trim();
    if (value !== null && typeof value === "object") {
      for (const key of ["message", "reason", "detail"]) {
        if (typeof value[key] === "string" && value[key].trim() !== "") return value[key].trim();
      }
      try {
        const encoded = JSON.stringify(value);
        if (encoded !== undefined && encoded !== "{}") return encoded;
      } catch {}
      return "Structured cancellation data was unavailable";
    }
    return value === undefined || value === null ? "" : String(value);
  }

  switch (reason?.kind) {
    case "user":
      return { severity: "benign", titleKey: "message.cancellation.user", detail: "" };
    case "hook": {
      const detail = safeDetail(reason.reason);
      return {
        severity: "warning",
        titleKey: "message.cancellation.hook",
        detail,
        ...(detail === "" ? { detailKey: "message.cancellation.hookHint" } : {}),
      };
    }
    case "parent":
      return {
        severity: "warning",
        titleKey: "message.cancellation.parent",
        detail: "",
        detailKey: "message.cancellation.parentHint",
      };
    case "disposed":
      return {
        severity: "error",
        titleKey: "message.cancellation.lifecycle",
        detail: "",
        detailKey: "message.cancellation.lifecycleHint",
      };
    case "legacy":
      return {
        severity: "error",
        titleKey: "message.cancellation.unknown",
        detail: "",
        detailKey: "message.cancellation.unknownHint",
      };
    default: {
      const detail = safeDetail(reason);
      return {
        severity: "error",
        titleKey: "message.cancellation.unknown",
        detail,
        ...(detail === "" ? { detailKey: "message.cancellation.unknownHint" } : {}),
      };
    }
  }
}

/** Project the durable turn/end envelope that the browser receives from persistence. */
export function cancellationPresentationFromTurnEnd(event) {
  if (event?.type !== "turn/end" || event?.data?.reason?.kind !== "aborted") return undefined;
  return {
    kind: "turn-cancellation",
    visible: true,
    turn: event.data.turn,
    seq: event.seq,
    time: event.time,
    ...cancellationPresentation(event.data.reason.reason),
  };
}

/** Apply the pinned DSH browser cancellation patch, failing loudly on upstream drift. */
export function patchSource(input) {
  if (input.includes(PATCH_MARKER)) return input;
  let source = input;
  // 0.2.2-rc.5 minifies the browser bundles: string literals arrive as
  // backtick templates and the declaration whitespace is gone. Every anchor
  // below is the minified spelling read out of the 0.2.2-rc.5 bundle; the
  // injected statements keep their own formatting.
  const failureTitle = 'node.code===`ACCOUNT_SIGNED_OUT`||node.code===`INTERRUPTED`?t(`message.taskStopped`):t(`message.turnError`)';

  source = replaceOnce(
    source,
    'function TurnErrorItem({node,t}){',
    `\t\t// ${PATCH_MARKER}: project structured aborted turn reasons through the existing turn-error seat.\n${cancellationPresentation.toString()}\n${cancellationPresentationFromTurnEnd.toString()}\n\t\t/** Persistent, turn-positioned feedback for a terminal failure or cancellation. */\n\t\tfunction TurnErrorItem({node,t}){`,
    "cancellation provenance helpers",
  );

  source = replaceOnce(
    source,
    'function TurnErrorItem({node,t}){return(0,react_jsx_runtime.jsxs)(`div`,{',
    `\t\tfunction TurnErrorItem({node,t}){\n\t\t\tconst cancellation = node.cancellation;\n\t\t\tconst detail = cancellation === void 0 ? failureMessage(node.message, node.code, t) : cancellation.detail || (cancellation.detailKey === void 0 ? "" : t(cancellation.detailKey));\n\t\t\tconst dot = cancellation?.severity === "benign" ? (0, react_jsx_runtime.jsx)("span", { "aria-hidden": true }) : (0, react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot, {\n\t\t\t\tstate: cancellation?.severity === "warning" ? "warning" : "error",\n\t\t\t\tclassName: MessageItem_module_css_default.turnErrorDot\n\t\t\t});\n\t\t\treturn(0,react_jsx_runtime.jsxs)(\`div\`,{`,
    "turn cancellation renderer state",
  );

  source = replaceOnce(
    source,
    'children:[(0,react_jsx_runtime.jsx)(_deepseek_ai_dsh_client_ui_primitives.StateDot,{state:`error`,className:MessageItem_module_css_default.turnErrorDot}),(0,react_jsx_runtime.jsxs)(`div`,{',
    'children:[dot,(0,react_jsx_runtime.jsxs)(`div`,{',
    "turn cancellation status dot",
  );

  source = replaceOnce(
    source,
    `children:[(0,react_jsx_runtime.jsx)(\`span\`,{className:MessageItem_module_css_default.turnErrorTitle,children:${failureTitle}}),(0,react_jsx_runtime.jsx)(\`span\`,{className:MessageItem_module_css_default.turnErrorMessage,children:failureMessage(node.message,node.code,t)})]`,
    `children:[(0,react_jsx_runtime.jsx)(\`span\`,{className:cancellation?.severity===\`warning\`?MessageItem_module_css_default.maxTokensTitle:MessageItem_module_css_default.turnErrorTitle,children:cancellation===void 0?(${failureTitle}):t(cancellation.titleKey)}),detail!==""&&(0,react_jsx_runtime.jsx)(\`span\`,{className:MessageItem_module_css_default.turnErrorMessage,children:detail})]`,
    "turn cancellation title and detail",
  );

  source = replaceOnce(
    source,
    'node.code!==void 0&&node.code!==`INTERRUPTED`&&(0,react_jsx_runtime.jsx)(`code`,{',
    'cancellation===void 0&&node.code!==void 0&&node.code!==`INTERRUPTED`&&(0,react_jsx_runtime.jsx)(`code`,{',
    "turn cancellation error code",
  );

  source = replaceOnce(
    source,
    '"message.stopped":`已停止`,',
    '"message.stopped":`已停止`,\n"message.cancellation.user":`已由用户停止`,\n"message.cancellation.hook":`已由安全检查停止`,\n"message.cancellation.hookHint":`安全检查在没有提供原因的情况下停止了本轮。`,\n"message.cancellation.parent":`随父任务停止`,\n"message.cancellation.parentHint":`父任务结束时停止了本轮。`,\n"message.cancellation.lifecycle":`任务意外中断`,\n"message.cancellation.lifecycleHint":`会话或传输生命周期在本轮完成前结束。`,\n"message.cancellation.unknown":`任务已中断`,\n"message.cancellation.unknownHint":`本轮在没有可用取消来源的情况下结束。`,',
    "Chinese cancellation locale",
  );

  source = replaceOnce(
    source,
    '"message.stopped":`Stopped`,',
    '"message.stopped":`Stopped`,\n"message.cancellation.user":`Stopped by user`,\n"message.cancellation.hook":`Stopped by security hook`,\n"message.cancellation.hookHint":`A security hook stopped this turn without providing a reason.`,\n"message.cancellation.parent":`Stopped with parent task`,\n"message.cancellation.parentHint":`The parent task ended this turn.`,\n"message.cancellation.lifecycle":`Task interrupted unexpectedly`,\n"message.cancellation.lifecycleHint":`The session or transport lifecycle ended before this turn completed.`,\n"message.cancellation.unknown":`Task interrupted`,\n"message.cancellation.unknownHint":`This turn ended without usable cancellation provenance.`,',
    "English cancellation locale",
  );

  source = replaceOnce(
    source,
    'function failureFrom(match){if(match.event.type!==`turn/end`)return void 0;const failure=endFailure(match.event.data.reason);',
    'function failureFrom(match){if(match.event.type!==`turn/end`)return void 0;\n\t\t\tif (match.event.data.reason.kind === "aborted" && !(match.event.data.reason.reason.kind === "hook" && match.event.data.reason.reason.reason === "deepseek-account/signed-out")) {\n\t\t\t\tconst cancellation = cancellationPresentation(match.event.data.reason.reason);\n\t\t\t\treturn {\n\t\t\t\t\tseq: match.event.seq,\n\t\t\t\t\ttime: match.event.time,\n\t\t\t\t\tmessage: cancellation.detail,\n\t\t\t\t\tcancellation\n\t\t\t\t};\n\t\t\t}\n\t\t\tconst failure=endFailure(match.event.data.reason);',
    "aborted turn projection",
  );

  source = replaceOnce(
    source,
    'if(event.type===`turn/end`&&endFailure(event.data.reason)!==void 0)return{',
    'if(event.type===`turn/end`&&(endFailure(event.data.reason)!==void 0||event.data.reason.kind===`aborted`))return{',
    "aborted turn match",
  );

  source = replaceOnce(
    source,
    'message:failure.message,...failure.code===void 0?{}:{code:failure.code}',
    'message:failure.message,...failure.code===void 0?{}:{code:failure.code},\n\t\t\t\t\t...failure.cancellation === void 0 ? {} : { cancellation: failure.cancellation }',
    "cancellation node data",
  );

  return source;
}

async function main() {
  const target = process.argv[2] ?? DEFAULT_TARGET;
  const before = await readFile(target, "utf8");
  const after = patchSource(before);
  if (after !== before) await writeFile(target, after);
  if (!after.includes(PATCH_MARKER)) throw new Error("DSH cancellation presentation patch did not apply");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
