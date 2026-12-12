import {
  installProductNameSubstitution,
  otherAppName,
} from "@t3tools/shared/productNameSubstitution";
import { getCurrentMessages, initializeGT, msg } from "gt-react/testing";
import { afterEach, expect, it } from "vite-plus/test";

const productMessage = msg`T3 Code build ${{ version: "1" }}`;
const bareProductMessage = msg`T3 process ${{ id: "1" }}`;
const connectMessage = msg`T3 Connect build ${{ version: "1" }}`;
const accountMessage = msg`T3 Account`;

afterEach(() => initializeGT());

it("renders the source locale with the fork product name", () => {
  initializeGT({ defaultLocale: "en", locale: "en", translations: {} });
  installProductNameSubstitution();

  expect(getCurrentMessages()(productMessage)).toBe("Snow Code build 1");
  expect(getCurrentMessages()(bareProductMessage)).toBe("Snow Code process 1");
  expect(getCurrentMessages()(connectMessage)).toBe("T3 Connect build 1");
  expect(getCurrentMessages()(accountMessage)).toBe("T3 Account");
});

it("renders a Chinese catalog message with the fork product name", () => {
  if (typeof productMessage === "string" || typeof bareProductMessage === "string") {
    throw new Error("test message must be hashed");
  }
  initializeGT({
    defaultLocale: "en",
    locale: "zh",
    translations: {
      zh: {
        [productMessage.$_hash]: "中文 T3 Code",
        [bareProductMessage.$_hash]: "已创建 T3 会话",
      },
    },
  });
  installProductNameSubstitution();

  expect(getCurrentMessages()(productMessage)).toBe("中文 Snow Code");
  expect(getCurrentMessages()(bareProductMessage)).toBe("已创建 Snow Code 会话");
  expect(getCurrentMessages()(connectMessage)).toBe("T3 Connect build 1");
});

it("renames an interpolated product name but not other apps' names", () => {
  initializeGT({ defaultLocale: "en", locale: "en", translations: {} });
  installProductNameSubstitution();
  const messages = getCurrentMessages();

  expect(messages(msg`Open ${{ product: "T3 Code" }} to refresh`)).toBe(
    "Open Snow Code to refresh",
  );
  expect(messages(msg`Drag T3 Code to System Settings`)).toBe("Drag Snow Code to System Settings");
  expect(messages(msg`Import from ${{ app: otherAppName("T3 Code") }}`)).toBe(
    "Import from T3 Code",
  );
  expect(messages(msg`Sign in to ${{ product: "T3 Connect" }}`)).toBe("Sign in to T3 Connect");
  expect(messages(msg`Ask ${{ product: "Claude Code" }} in ${{ app: "Cursor" }}`)).toBe(
    "Ask Claude Code in Cursor",
  );
  expect(messages(msg`Renamed to ${{ name: "My T3 Code fork" }}`)).toBe(
    "Renamed to My T3 Code fork",
  );
});
