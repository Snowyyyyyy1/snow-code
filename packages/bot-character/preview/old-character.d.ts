// The private renderer this preview compares against, when the checkout has it.
declare module "old-character" {
  interface OldFrame {
    readonly look: { readonly shape: string; readonly color: string };
    readonly state: string;
    readonly size: number;
    readonly still?: boolean;
  }
  export const characterRenderer: {
    mount(host: HTMLElement, frame: OldFrame): { update(frame: OldFrame): void; destroy(): void };
  } | null;
}
