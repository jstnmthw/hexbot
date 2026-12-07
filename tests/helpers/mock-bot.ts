// HexBot — Mock bot helper for testing
// Creates a Bot-like object with real modules but a mock IRC client.
import { CommandHandler } from '../../src/command-handler';
import { BanStore } from '../../src/core/ban-store';
import { ChannelSettings } from '../../src/core/channel-settings';
import { ChannelState } from '../../src/core/channel-state';
import { registerChannelCommands } from '../../src/core/commands/channel-commands';
import { registerDispatcherCommands } from '../../src/core/commands/dispatcher-commands';
import { registerIRCAdminCommands } from '../../src/core/commands/irc-commands-admin';
import { registerPermissionCommands } from '../../src/core/commands/permission-commands';
import { registerPluginCommands } from '../../src/core/commands/plugin-commands';
import { IRCCommands } from '../../src/core/irc-commands';
import { Permissions } from '../../src/core/permissions';
import { Services } from '../../src/core/services';
import { SettingsRegistry } from '../../src/core/settings-registry';
import { BotDatabase } from '../../src/database';
import { EventDispatcher } from '../../src/dispatcher';
import { BotEventBus } from '../../src/event-bus';
import { IRCBridge } from '../../src/irc-bridge';
import { type Logger, createLogger } from '../../src/logger';
import { PluginLoader } from '../../src/plugin-loader';
import type { BotConfig } from '../../src/types';
import { MockIRCClient } from './mock-irc';

/**
 * A fully wired bot fixture for plugin and integration tests. Every
 * production module is real (in-memory database, real dispatcher, real
 * permissions, real channel-state) except the IRC client, which is the
 * `MockIRCClient` capture/replay double. `cleanup()` MUST be called from
 * `afterEach` — it detaches every listener and closes the database, so
 * leaking a `MockBot` across tests will leave dangling event handlers
 * fighting fresh ones.
 */
export interface MockBot {
  client: MockIRCClient;
  db: BotDatabase;
  permissions: Permissions;
  dispatcher: EventDispatcher;
  commandHandler: CommandHandler;
  eventBus: BotEventBus;
  bridge: IRCBridge;
  channelState: ChannelState;
  ircCommands: IRCCommands;
  services: Services;
  channelSettings: ChannelSettings;
  banStore: BanStore;
  pluginLoader: PluginLoader;
  botConfig: BotConfig;
  logger: Logger;
  /** Unload plugins, detach every wired module, and close the database. Call from `afterEach`. */
  cleanup(): void;
}

/**
 * Create a silent logger for tests (level set to 'error' to suppress most output).
 * Tests that need to assert on log calls can still use vi.spyOn().
 */
export function createSilentLogger(): Logger {
  return createLogger('error');
}

/**
 * Create a fully wired mock bot for testing.
 * Uses a real database (in-memory), real dispatcher, real permissions,
 * and a mock IRC client.
 */
export function createMockBot(options?: { botNick?: string; currentNick?: string }): MockBot {
  const botNick = options?.botNick ?? 'testbot';
  // currentNick is the bot's active IRC nick (defaults to botNick / config nick).
  // Set it differently from botNick to test nick-recovery scenarios.
  const currentNick = options?.currentNick ?? botNick;
  const logger = createSilentLogger();

  const db = new BotDatabase(':memory:', logger);
  db.open();

  const eventBus = new BotEventBus();
  const permissions = new Permissions(db, logger, eventBus);
  const dispatcher = new EventDispatcher(permissions, logger);
  const commandHandler = new CommandHandler(permissions);
  const client = new MockIRCClient();
  client.user.nick = currentNick;

  // Wire up core modules (channelState must be created before IRCBridge so it can be passed in)
  const channelState = new ChannelState(client, eventBus, logger);
  channelState.attach();

  // Wire up bridge — pass channelState so kicked-user hostmask lookup works
  const bridge = new IRCBridge({
    client,
    dispatcher,
    botNick: currentNick,
    channelState,
    logger,
  });
  bridge.attach();

  const ircCommands = new IRCCommands(client, db, undefined, logger);

  const botConfig: BotConfig = {
    irc: {
      host: 'localhost',
      port: 6667,
      tls: false,
      nick: botNick,
      username: botNick,
      realname: botNick,
      channels: ['#test'],
    },
    owner: { handle: 'admin', hostmask: '*!*@localhost' },
    identity: { method: 'hostmask', require_acc_for: [] },
    services: { type: 'none', nickserv: 'NickServ', password: '', sasl: false },
    database: ':memory:',
    pluginDir: './plugins',
    logging: { level: 'info', mod_actions: false },
  };

  const services = new Services({
    client,
    servicesConfig: botConfig.services,
    eventBus,
    logger,
    channelState,
  });
  services.attach();

  const channelSettings = new ChannelSettings(db, logger.child('channel-settings'));
  const banStore = new BanStore(db, (s) => s.toLowerCase());
  // Plugin-loader needs the same scope-registry plumbing the production
  // Bot does so plugins migrating to api.settings.register/get see live
  // values backed by the in-memory DB.
  const coreSettings = new SettingsRegistry({
    scope: 'core',
    namespace: 'core',
    db,
    logger: logger.child('core-settings'),
    auditActions: { set: 'coreset-set', unset: 'coreset-unset' },
  });
  const pluginSettings = new Map<string, SettingsRegistry>();

  const pluginLoader = new PluginLoader({
    pluginDir: './plugins',
    dispatcher,
    eventBus,
    db,
    permissions,
    botConfig,
    ircClient: client,
    channelState,
    ircCommands,
    services,
    channelSettings,
    coreSettings,
    pluginSettings,
    banStore,
    logger,
  });

  // Register commands
  registerPermissionCommands({ handler: commandHandler, permissions });
  registerDispatcherCommands({ handler: commandHandler, dispatcher });
  registerIRCAdminCommands({
    handler: commandHandler,
    client,
    botInfo: {
      getUptime: () => 60_000,
      getChannels: () => ['#test'],
      getBindCount: () => dispatcher.listBinds().length,
      getUserCount: () => permissions.listUsers().length,
      getReconnectState: () => null,
    },
    db,
  });
  registerPluginCommands({ handler: commandHandler, pluginLoader, pluginDir: './plugins', db });
  registerChannelCommands({ handler: commandHandler, channelSettings, db });

  return {
    client,
    db,
    permissions,
    dispatcher,
    commandHandler,
    eventBus,
    bridge,
    channelState,
    ircCommands,
    services,
    channelSettings,
    banStore,
    pluginLoader,
    botConfig,
    logger,
    cleanup() {
      // Tear plugins down before closing the DB, as Bot.shutdown() does.
      // Plugins loaded in a `beforeAll` arm real timers (fake timers are
      // per-test); left running, they fire after db.close() and surface as
      // an unhandled error in whichever test runs next. A sync teardown
      // finishes inside unload()'s synchronous prefix, so it lands first.
      for (const { name } of pluginLoader.list().reverse()) {
        pluginLoader.unload(name).catch(() => undefined);
      }
      services.detach();
      channelState.detach();
      bridge.detach();
      db.close();
    },
  };
}
