/**
 * The EPUB reader page also loads under a loopback forwarder's `/<token>` prefix, where an
 * absolute `/assets/...` would lose the token. Its URLs are relative; the app's own index keeps
 * absolute ones, since it serves deep routes.
 */
export const renderBuiltUrl = (
  filename: string,
  context: { readonly hostId: string; readonly hostType: "js" | "css" | "html" },
): string | { readonly relative: true } | undefined => {
  if (context.hostType !== "html") return { relative: true };
  return context.hostId.endsWith("epub-preview.html") ? `./${filename}` : undefined;
};
