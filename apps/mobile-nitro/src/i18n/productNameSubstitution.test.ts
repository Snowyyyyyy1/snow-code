import {
  installProductNameSubstitution,
  otherAppName,
} from "@t3tools/shared/productNameSubstitution";
import { initializeGT, m, msg } from "gt-i18n";
import { expect, it } from "vite-plus/test";

const productMessage = msg`T3 Code build ${{ version: "1" }}`;
const connectMessage = msg`T3 Connect build ${{ version: "1" }}`;

it("renders the source locale with the fork product name", async () => {
  await initializeGT({
    defaultLocale: "en",
    locale: "en",
    locales: ["en", "zh"],
    loadTranslations: async () => ({}),
  });
  installProductNameSubstitution();

  expect(m(productMessage)).toBe("Snow Code build 1");
  expect(m(connectMessage)).toBe("T3 Connect build 1");
  expect(m(msg`Open ${{ product: "T3 Code" }}`)).toBe("Open Snow Code");
  expect(m(msg`Import from ${{ app: otherAppName("T3 Code") }}`)).toBe("Import from T3 Code");
  expect(m(msg`Ask ${{ product: "Claude Code" }}`)).toBe("Ask Claude Code");
});

it("renders a Chinese catalog message with the fork product name", async () => {
  if (typeof productMessage === "string") throw new Error("test message must be hashed");
  await initializeGT({
    defaultLocale: "en",
    locale: "zh",
    locales: ["en", "zh"],
    loadTranslations: async () => ({ [productMessage.$_hash]: "中文 T3 Code" }),
  });
  installProductNameSubstitution();

  expect(m(productMessage)).toBe("中文 Snow Code");
  expect(m(connectMessage)).toBe("T3 Connect build 1");
});
