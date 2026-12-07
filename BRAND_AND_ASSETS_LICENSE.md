# Snow Code Brand and Artwork License

Copyright (c) 2026 Snowyy (@Snowyyyyyy1). All rights reserved.

The [MIT License](./LICENSE) in this repository applies **only to the source code**. It does not grant any copyright, trademark, or other intellectual property rights in the Snow Code brand identity or original visual and artwork assets listed below.

All rights in the Covered Assets are strictly reserved by Snowyy ([`@Snowyyyyyy1`](https://github.com/Snowyyyyyy1)).

## Covered Assets

This policy covers the following Snow Code brand elements and original artwork ("Covered Assets"):

### 1. Names, marks, and identifiers

- The product name **Snow Code**
- The CLI command and short identifier **`snw`**
- The original bot name and identity **Lumi**
- The domain **`snw.moe`** (including subdomains such as `code.snw.moe`) and reverse-DNS identifiers such as `moe.snw.snowcode`
- The Snow Code six-pointed snowflake mark (vector paths and rendered forms)

### 2. Brand icons and visual files in this repository

- **Icon sources and logo**
  - [`assets/prod/logo.svg`](./assets/prod/logo.svg)
  - [`assets/prod/app-icon.icon/Assets/text.svg`](./assets/prod/app-icon.icon/Assets/text.svg) and [`assets/prod/app-icon.icon/icon.json`](./assets/prod/app-icon.icon/icon.json)
  - [`assets/nightly/app-icon.icon/Assets/text.svg`](./assets/nightly/app-icon.icon/Assets/text.svg), [`assets/nightly/app-icon.icon/Assets/background.svg`](./assets/nightly/app-icon.icon/Assets/background.svg), and [`assets/nightly/app-icon.icon/icon.json`](./assets/nightly/app-icon.icon/icon.json)
  - [`assets/dev/app-icon.icon/Assets/text.svg`](./assets/dev/app-icon.icon/Assets/text.svg), [`assets/dev/app-icon.icon/Assets/annotations.svg`](./assets/dev/app-icon.icon/Assets/annotations.svg), and [`assets/dev/app-icon.icon/icon.json`](./assets/dev/app-icon.icon/icon.json) _(excluding the upstream blueprint grid layer in `assets/dev/app-icon.icon/Assets/background.svg`, which originates from T3 Tools, Inc.)_
- **Exported application icons** _(some filenames retain legacy `t3-` prefixes for build-script compatibility, while their artwork is the Snow Code snowflake icon)_
  - `assets/prod/black-*.png`, `assets/prod/t3-black-*.png`, and `assets/prod/t3-black-*.ico`
  - `assets/nightly/nightly-*.png` and `assets/nightly/nightly-*.ico`
  - `assets/dev/blueprint-*.png` and `assets/dev/blueprint-*.ico`
- **Web public icons**
  - `apps/web/public/apple-touch-icon.png`
  - `apps/web/public/favicon-16x16.png`
  - `apps/web/public/favicon-32x32.png`
  - `apps/web/public/favicon.ico`
  - `apps/web/public/icon-192x192.png`
  - `apps/web/public/icon-512x512.png`
- **Android launcher and notification icons**
  - `apps/mobile/assets/android-icon-foreground.png`
  - `apps/mobile/assets/android-icon-mark.png`
  - `apps/mobile/assets/android-icon-background-dev.png`
  - `apps/mobile/assets/android-icon-background-nightly.png`
  - `apps/mobile/assets/android-notification-icon.png`
- **Inline snowflake mark artwork**
  - The snowflake vector path and mark artwork embedded in [`apps/web/src/components/SnowMark.tsx`](./apps/web/src/components/SnowMark.tsx) and [`apps/mobile/src/components/SnowMark.tsx`](./apps/mobile/src/components/SnowMark.tsx). The surrounding TypeScript and React component code remains licensed under the [MIT License](./LICENSE), while the snowflake mark artwork itself is reserved under this policy.

### 3. Original bot character and motion artwork

- Original bot character designs, illustrations, avatar artwork, custom morph glyphs, bodies, facial expressions, and animation or motion assets that Snowyy created for Snow Code.

**Not covered: the default bot character.** The default bot character and its look (its design, art, motion, and the renderer that draws it), kept in `private/character` outside this public repository, come from a third party. This policy does not cover them, and Snow Code claims no rights in them. They remain the property of their rights holders.

## Permitted Uses

Without needing separate written permission, you may:

- **Clone and build for personal use:** Clone this repository and compile, run, or test unmodified Snow Code locally for your own personal or internal non-redistributed use.
- **Make factual, nominative references:** Refer to **Snow Code** in plain text, documentation, articles, videos, or discussions when truthfully describing or linking to the official project, provided you do not imply sponsorship, endorsement, or official affiliation.
- **Contribute to this repository:** Submit pull requests, issues, patches, and other contributions to the official Snow Code repository.

## Prohibited Uses and Forks

Except as expressly permitted above, you may not use, copy, modify, merge, publish, distribute, sublicense, sell, or display any Covered Assets without prior written permission from Snowyy.

In particular, without prior written permission, you may **not**:

- Reuse the **Snow Code** name, **`snw`** brand, **Lumi** identity, **`snw.moe`** domain branding, the snowflake icon or logo, or original Snow Code character artwork in any third-party distribution, modified build, repackaged binary or installer, fork, website, package registry listing, or app store listing.
- Use any Covered Assets in commercial products, hosted services, merchandise, or promotional materials.
- Suggest or imply that an unofficial build, fork, or derivative project is official, endorsed by, or affiliated with Snow Code or Snowyy.

If you publish or distribute a fork, modified build, or derivative project based on the MIT-licensed source code, you **must** remove and replace all Covered Assets (including names, logos, icons, and original artwork) with your own branding and artwork.

## Upstream and Third-Party Assets

This policy does not claim ownership over upstream or third-party assets present in the repository or ecosystem:

- **Upstream T3 Tools, Inc. assets:** Snow Code is an unofficial fork of T3 Code. T3 Code trademarks, wordmarks, and remaining unmodified upstream artwork (including `TRADEMARK.md`, `apps/desktop/resources/dmg/dmg-background-*.svg`, `apps/docs/public/logo.svg`, `assets/dev/app-icon.icon/Assets/background.svg`, `apps/mobile/assets/widget/T3Mark.svg`, and unmodified T3 assets under `apps/mobile-nitro/`) remain the property of T3 Tools, Inc. See [`TRADEMARK.md`](./TRADEMARK.md).
- **Third-party marks, icons, fonts, and engines:** Logos and marks of third-party providers, platforms, and tools (such as Claude/Anthropic, OpenAI/ChatGPT/Codex, Google/Gemini/Antigravity, xAI/Grok, Cursor, GitHub, GitLab, Bitbucket, Azure DevOps, Forgejo, Linear, and others), third-party icon packs (such as `apps/mobile/assets/file-icons/` and Tabler icons), bundled fonts (see `apps/mobile/assets/fonts/THIRD_PARTY_NOTICES.md`), and any third-party character rendering engines or third-party animation assets (including the default bot character in `private/character`) remain the property of their respective rights holders and are subject to their respective licenses and trademark policies.

## Contact and Permissions

All rights not expressly granted in this document are reserved.

For permission requests or questions regarding Snow Code branding and artwork, please contact Snowyy via the official repository:

- Repository: [https://github.com/Snowyyyyyy1/snow-code](https://github.com/Snowyyyyyy1/snow-code)
- Copyright Holder: Snowyy ([https://github.com/Snowyyyyyy1](https://github.com/Snowyyyyyy1))
