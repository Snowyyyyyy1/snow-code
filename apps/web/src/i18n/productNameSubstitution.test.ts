import { installProductNameSubstitution } from "@t3tools/shared/productNameSubstitution";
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
