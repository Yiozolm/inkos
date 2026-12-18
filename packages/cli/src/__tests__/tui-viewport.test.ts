import React from "react";
import { describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import type { InteractionSession } from "@actalk/inkos-core";
import { getTuiCopy } from "../tui/i18n.js";
import { buildDashboardViewModel } from "../tui/dashboard-model.js";
import { InkTuiApp, InkTuiDashboard } from "../tui/dashboard.js";
import { displayWidth, wrapTerminalLines } from "../tui/viewport-lines.js";

function makeLongSession(messageCount: number): InteractionSession {
  const messages = Array.from({ length: messageCount }, (_, idx) => ({
    role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    content: idx % 2 === 0
      ? `用户消息 #${idx + 1}：继续推进主线剧情`
      : [
          `助手回复 #${idx + 1}：`,
          `- 第一条详细说明内容，用于测试长文本在终端宽度下的自动折行效果（条目 ${idx + 1}A）`,
          `- 第二条详细说明内容，包含 **加粗标记** 与中文全角标点（条目 ${idx + 1}B）`,
          `- 结尾标记 END_MARKER_${idx + 1}`,
        ].join("\n"),
    timestamp: 1000 + idx * 10,
  }));

  return {
    sessionId: "session-viewport-test",
    projectRoot: "/tmp/inkos-test",
    activeBookId: "bodyshop2047",
    messages,
  };
}

describe("TUI viewport wrapping and bounded height", () => {
  it("wraps CJK text strictly within maxWidth while preserving bold without full ANSI reset", () => {
    const wrapped = wrapTerminalLines("前面是\x1b[1m加粗中文文本测试内容\x1b[22m结尾", 10);
    expect(wrapped.length).toBeGreaterThan(1);
    for (const line of wrapped) {
      expect(displayWidth(line)).toBeLessThanOrEqual(10);
      expect(line).not.toContain("\x1b[0m");
    }
    expect(wrapped.some((line) => line.includes("\x1b[1m"))).toBe(true);
  });

  it("anchors long conversation history to the bottom within conversationHeight and scrolls by lines", () => {
    const session = makeLongSession(12);
    const copy = getTuiCopy("zh-CN");
    const bottom = buildDashboardViewModel({
      copy,
      projectName: "inkos",
      activeBookTitle: "bodyshop2047",
      modelLabel: "gpt-5",
      session,
      isSubmitting: false,
      terminalRows: 24,
      terminalColumns: 80,
      scrollOffset: 0,
    });

    expect(bottom.visibleLines.length).toBeLessThanOrEqual(bottom.conversationHeight);
    expect(bottom.maxScrollOffset).toBeGreaterThan(0);
    const bottomText = bottom.visibleLines.map((line) => line.text).join("\n");
    expect(bottomText).toContain("END_MARKER_12");
    expect(bottomText).not.toContain("用户消息 #1：");

    const top = buildDashboardViewModel({
      copy,
      projectName: "inkos",
      activeBookTitle: "bodyshop2047",
      modelLabel: "gpt-5",
      session,
      isSubmitting: false,
      terminalRows: 24,
      terminalColumns: 80,
      scrollOffset: bottom.maxScrollOffset + 999,
    });

    expect(top.scrollOffset).toBe(bottom.maxScrollOffset);
    expect(top.visibleLines.length).toBeLessThanOrEqual(top.conversationHeight);
    expect(top.visibleLines.map((line) => line.text).join("\n")).toContain("用户消息 #1：");
    expect(top.statusPrimaryLine).toContain("上翻");
  });

  it("renders InkTuiDashboard within terminalRows so Ink never overflows into clearTerminal", () => {
    const session = makeLongSession(16);
    const { lastFrame, unmount } = render(
      React.createElement(InkTuiDashboard, {
        locale: "zh-CN",
        projectName: "inkos",
        activeBookTitle: "bodyshop2047",
        modelLabel: "gpt-5",
        session,
        inputValue: "",
        isSubmitting: false,
        terminalRows: 24,
        terminalColumns: 80,
        scrollOffset: 0,
      }),
    );

    const frame = lastFrame() ?? "";
    const physicalRows = frame.split("\n").length;
    expect(physicalRows).toBeLessThanOrEqual(24);
    expect(frame).toContain("END_MARKER_16");
    unmount();
  });

  it("scrolls up and back down with PageUp and PageDown inside InkTuiApp", async () => {
    const session = makeLongSession(16);
    const { lastFrame, stdin, unmount } = render(
      React.createElement(InkTuiApp, {
        locale: "zh-CN",
        projectRoot: "/tmp/inkos-test",
        projectName: "inkos",
        modelLabel: "gpt-5",
        initialSession: session,
      }),
    );

    expect(lastFrame()).toContain("END_MARKER_16");

    stdin.write("\x1b[5~");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(lastFrame()).toContain("上翻");

    stdin.write("\x1b[6~");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(lastFrame()).toContain("END_MARKER_16");
    unmount();
  });
});
