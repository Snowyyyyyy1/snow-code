import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import {
  botToolPermissionEntries,
  formatAllowlistItems,
  parseAllowlistItems,
} from "@t3tools/client-runtime/bots";
import {
  type Bot,
  type BotCapabilities,
  type BotCapabilityMode,
  type BotId,
  type BotToolPermission,
  type EnvironmentId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useEnvironmentBots } from "../../state/bots";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { failureMessage } from "./botCommandFailure";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

type CapabilitiesRouteParams = { readonly environmentId: EnvironmentId; readonly botId: BotId };

const CAPABILITY_MODE_LABELS: Record<BotCapabilityMode, string | Msg> = {
  inherit: msg("Inherit"),
  allowlist: msg("Allowlist"),
};

const TOOL_PERMISSION_LABELS: Record<BotToolPermission, string | Msg> = {
  allow: msg("Allow"),
  ask: msg("Ask"),
  deny: msg("Deny"),
};

const TOOL_PERMISSIONS = [
  "allow",
  "ask",
  "deny",
] as const satisfies ReadonlyArray<BotToolPermission>;

/** The bot's skills, MCP servers, built-in tools and per-tool rules; each change saves at once. */
export function SettingsBotCapabilitiesRouteScreen({
  route,
}: StaticScreenProps<CapabilitiesRouteParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, botId } = route.params;
  const bots = useEnvironmentBots(environmentId);
  const bot = bots?.find((candidate) => candidate.id === botId);
  return (
    <SettingsScreen title={gt`Skills & Tools`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {bot ? (
          <BotCapabilitiesForm environmentId={environmentId} bot={bot} />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {bots === null ? gt`Loading bots…` : gt`This bot no longer exists.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function BotCapabilitiesForm(props: { readonly environmentId: EnvironmentId; readonly bot: Bot }) {
  const gt = useGT();
  const { environmentId, bot } = props;
  const canWrite = useAtomValue(serverEnvironment.updateBot.permissionAtom(environmentId));
  const updateBot = useAtomCommand(serverEnvironment.updateBot, { reportFailure: false });
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const knownSkills = [
    ...new Set(
      providers.flatMap((provider) => [
        ...provider.skills.map((skill) => skill.name),
        ...(provider.workspaceSnapshots ?? []).flatMap((snapshot) =>
          snapshot.skills.map((skill) => skill.name),
        ),
      ]),
    ),
  ].sort();
  const knownMcpServers = Object.keys(settings?.mcpServers ?? {}).sort();
  const disabled = !canWrite;

  const save = async (
    input: { readonly capabilities: BotCapabilities } | Pick<Bot, "toolPermissions">,
    failureTitle: string,
  ) => {
    if (!canWrite) return;
    const outcome = await updateBot({ environmentId, input: { id: bot.id, ...input } });
    const error = failureMessage(outcome);
    if (error !== null) Dialog.alert(failureTitle, error);
  };
  const saveCapabilities = (capabilities: BotCapabilities) =>
    void save({ capabilities }, gt`Could not save capabilities`);
  const saveToolPermissions = (toolPermissions: Bot["toolPermissions"]) =>
    void save({ toolPermissions }, gt`Could not save tool permissions`);

  return (
    <View className="gap-5">
      <CapabilitySection
        title={gt`Skills`}
        description={gt`Control which workspace and provider skills this bot can load.`}
        mode={bot.capabilities.skills}
        allowItems={bot.capabilities.skillAllow}
        suggestions={knownSkills}
        disabled={disabled}
        onModeChange={(skills) => saveCapabilities({ ...bot.capabilities, skills })}
        onAllowItemsChange={(skillAllow) =>
          saveCapabilities({ ...bot.capabilities, skillAllow: [...skillAllow] })
        }
      />
      <CapabilitySection
        title={gt`MCP servers`}
        description={gt`Restrict which MCP servers are active in this bot's threads.`}
        mode={bot.capabilities.mcp}
        allowItems={bot.capabilities.mcpAllow}
        suggestions={knownMcpServers}
        disabled={disabled}
        onModeChange={(mcp) => saveCapabilities({ ...bot.capabilities, mcp })}
        onAllowItemsChange={(mcpAllow) =>
          saveCapabilities({ ...bot.capabilities, mcpAllow: [...mcpAllow] })
        }
      />
      <CapabilitySection
        title={gt`Built-in tools`}
        description={gt`Optionally limit built-in tools to an explicit allowlist.`}
        mode={bot.capabilities.tools}
        allowItems={bot.capabilities.toolAllow}
        suggestions={[]}
        disabled={disabled}
        onModeChange={(tools) => saveCapabilities({ ...bot.capabilities, tools })}
        onAllowItemsChange={(toolAllow) =>
          saveCapabilities({ ...bot.capabilities, toolAllow: [...toolAllow] })
        }
      />
      <ToolPermissionsSection
        permissions={bot.toolPermissions}
        disabled={disabled}
        onChange={saveToolPermissions}
      />
    </View>
  );
}

function CapabilitySection(props: {
  readonly title: string;
  readonly description: string;
  readonly mode: BotCapabilityMode;
  readonly allowItems: ReadonlyArray<string>;
  readonly suggestions: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onModeChange: (mode: BotCapabilityMode) => void;
  readonly onAllowItemsChange: (items: ReadonlyArray<string>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { allowItems } = props;
  // A name typed by hand stays listed beside the known ones, so it can be switched off too.
  const listed = [...new Set([...props.suggestions, ...allowItems])];
  const editNames = () =>
    Dialog.prompt({
      title: gt`${{ title: props.title }} allowlist`,
      message: gt`Comma-separated names…`,
      initialValue: formatAllowlistItems(allowItems),
      confirmText: gt`Save`,
      onConfirm: (value) => props.onAllowItemsChange(parseAllowlistItems(value)),
    });
  return (
    <SettingsSection title={props.title} footer={props.description}>
      <View className="px-4 py-3">
        <SegmentedControl
          variant="card"
          size="compact"
          options={(["inherit", "allowlist"] as const).map((value) => ({
            value,
            label: m(CAPABILITY_MODE_LABELS[value]),
          }))}
          selected={props.mode}
          onSelect={(mode) => {
            if (!props.disabled && mode !== props.mode) props.onModeChange(mode);
          }}
        />
      </View>
      {props.mode === "allowlist" ? (
        <>
          {listed.map((name) => (
            <View key={name} className="border-t border-border-subtle">
              <ListToggleRow
                label={name}
                value={allowItems.includes(name)}
                disabled={props.disabled}
                onValueChange={(on) =>
                  props.onAllowItemsChange(
                    on ? [...allowItems, name] : allowItems.filter((item) => item !== name),
                  )
                }
              />
            </View>
          ))}
          <View className="border-t border-border-subtle">
            <ListActionRow
              icon="pencil"
              label={gt`Edit names`}
              disabled={props.disabled}
              onPress={editNames}
            />
          </View>
        </>
      ) : null}
    </SettingsSection>
  );
}

function ToolPermissionsSection(props: {
  readonly permissions: Bot["toolPermissions"];
  readonly disabled: boolean;
  readonly onChange: (permissions: Bot["toolPermissions"]) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const entries = botToolPermissionEntries(props.permissions);
  const addRule = () =>
    Dialog.prompt({
      title: gt`Add tool rule`,
      message: gt`Tool name (e.g. Bash)`,
      initialValue: "",
      confirmText: gt`Add`,
      onConfirm: (value) => {
        const name = value.trim();
        if (name.length > 0) props.onChange({ ...props.permissions, [name]: "ask" });
      },
    });
  return (
    <SettingsSection
      title={gt`Tool permission rules`}
      footer={gt`Override individual tools to allow, ask for approval, or deny.`}
    >
      {entries.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          {gt`No per-tool overrides configured.`}
        </Text>
      ) : (
        entries.map(([toolName, permission], index) => (
          <Menu
            key={toolName}
            actions={[
              ...TOOL_PERMISSIONS.map((value) => ({
                id: value,
                title: m(TOOL_PERMISSION_LABELS[value]),
                state: value === permission ? ("on" as const) : undefined,
                attributes: { disabled: props.disabled },
              })),
              {
                id: "remove",
                title: gt`Remove`,
                attributes: { destructive: true, disabled: props.disabled },
              },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event === "remove") {
                props.onChange(
                  Object.fromEntries(
                    Object.entries(props.permissions).filter(([key]) => key !== toolName),
                  ),
                );
                return;
              }
              const next = TOOL_PERMISSIONS.find((value) => value === nativeEvent.event);
              if (next && next !== permission) {
                props.onChange({ ...props.permissions, [toolName]: next });
              }
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Permission for ${{ toolName }}, ${{ value: m(TOOL_PERMISSION_LABELS[permission]) }}`}
              disabled={props.disabled}
              className={
                index > 0
                  ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  : "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
              }
            >
              <Text
                textRole="body"
                className="min-w-0 flex-1 font-mono text-foreground"
                numberOfLines={1}
              >
                {toolName}
              </Text>
              <Text textRole="footnote" className="text-foreground-muted">
                {m(TOOL_PERMISSION_LABELS[permission])}
              </Text>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
          </Menu>
        ))
      )}
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="plus"
          label={gt`Add tool rule`}
          disabled={props.disabled}
          onPress={addRule}
        />
      </View>
    </SettingsSection>
  );
}
