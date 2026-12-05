import { installProductNameSubstitution } from "@t3tools/shared/productNameSubstitution";
import { getCurrentMessages, initializeGT, msg } from "gt-react-native/testing";
import { afterEach, expect, it } from "vite-plus/test";

const productMessage = msg`T3 Code build ${{ version: "1" }}`;
const connectMessage = msg`T3 Connect build ${{ version: "1" }}`;

afterEach(() => initializeGT());

it("renders the source locale with the fork product name", () => {
  initializeGT({ defaultLocale: "en", locale: "en", translations: {} });
  installProductNameSubstitution();

  expect(getCurrentMessages()(productMessage)).toBe("Snow Code build 1");
  expect(getCurrentMessages()(connectMessage)).toBe("T3 Connect build 1");
});

it("renders a Chinese catalog message with the fork product name", () => {
  if (typeof productMessage === "string") throw new Error("test message must be hashed");
  initializeGT({
    defaultLocale: "en",
    locale: "zh",
    translations: { zh: { [productMessage.$_hash]: "中文 T3 Code" } },
  });
  installProductNameSubstitution();

  expect(getCurrentMessages()(productMessage)).toBe("中文 Snow Code");
  expect(getCurrentMessages()(connectMessage)).toBe("T3 Connect build 1");
});
