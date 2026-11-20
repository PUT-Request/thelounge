import _ from "lodash";
import {UAParser} from "ua-parser-js";
import escapeRegExp from "lodash/escapeRegExp";
import crypto from "crypto";
import colors from "./colors";

import log from "./log";
import Helper from "./helper";
import Chan, {ChanConfig} from "./models/chan";
import Msg from "./models/msg";
import Config from "./config";
import {condensedTypes} from "../shared/irc";
import {MessageType} from "../shared/types/msg";
import {SharedMention} from "../shared/types/mention";

import inputs from "./plugins/inputs";
import PublicClient from "./plugins/packages/publicClient";
import SqliteMessageStorage from "./plugins/messageStorage/sqlite";
import TextFileMessageStorage from "./plugins/messageStorage/text";
import MassEventAggregator from "./plugins/massEventAggregator";
import Network, {IgnoreListItem, NetworkConfig, NetworkWithIrcFramework} from "./models/network";
import ClientManager from "./clientManager";
import {MessageStorage} from "./plugins/messageStorage/types";
import {StorageCleaner} from "./storageCleaner";
import {SearchQuery, SearchResponse} from "../shared/types/storage";
import {SharedChan, ChanType} from "../shared/types/chan";
import {SharedNetwork} from "../shared/types/network";
import {ServerToClientEvents} from "../shared/types/socket-events";

const events = [
	"away",
	"cap",
	"connection",
	"unhandled",
	"ctcp",
	"chghost",
	"error",
	"help",
	"info",
	"invite",
	"join",
	// chathistory subscribes to joins and must run after the join handler
	// above has created the channel object
	"chathistory",
	"kick",
	"list",
	"mode",
	"modelist",
	"monitor",
	"motd",
	"message",
	"names",
	"nick",
	"part",
	"quit",
	"sasl",
	"spgroups",
	"spjoin",
	"tagmsg",
	"topic",
	"welcome",
	"whois",
	"standard-reply",
];

type ClientPushSubscription = {
	endpoint: string;
	keys: {
		p256dh: string;
		auth: string;
	};
};

type AttachedClient = {
	lastUse: number;
	ip: string;
	agent: string;
	pushSubscription?: ClientPushSubscription;
};

export type UserConfig = {
	log: boolean;
	password: string;
	sessions: {
		[token: string]: AttachedClient;
	};
	clientSettings: {
		[key: string]: any;
	};
	browser?: {
		language?: string;
		ip?: string;
		hostname?: string;
		isSecure?: boolean;
	};
	networks?: NetworkConfig[];
};

class Client {
	awayMessage!: string;
	lastActiveChannel!: number;
	attachedClients!: {
		[socketId: string]: {token: string; openChannel: number};
	};
	config!: UserConfig;
	id: string;
	idMsg!: number;
	idChan!: number;
	name!: string;
	networks!: Network[];
	mentions!: SharedMention[];
	manager!: ClientManager;
	messageStorage!: MessageStorage[];
	highlightRegex!: RegExp | null;
	highlightExceptionRegex!: RegExp | null;
	messageProvider?: SqliteMessageStorage;
	massEventAggregator!: MassEventAggregator;
	searchInProgress = false;

	fileHash!: string;

	constructor(manager: ClientManager, name?: string, config = {} as UserConfig) {
		this.id = crypto.randomUUID();
		_.merge(this, {
			awayMessage: "",
			lastActiveChannel: -1,
			attachedClients: {},
			config: config,
			idChan: 1,
			idMsg: 1,
			name: name,
			networks: [],
			mentions: [],
			manager: manager,
			messageStorage: [],
			highlightRegex: null,
			highlightExceptionRegex: null,
			messageProvider: undefined,
		});

		const client = this;

		client.config.log = Boolean(client.config.log);
		client.config.password = String(client.config.password);

		// Initialize mass event aggregator for handling netsplits/mass reconnects
		client.massEventAggregator = new MassEventAggregator(client);

		if (!Config.values.public && client.config.log) {
			if (Config.values.messageStorage.includes("sqlite")) {
				client.messageProvider = new SqliteMessageStorage(client.name);

				if (Config.values.storagePolicy.enabled) {
					log.info(
						`Activating storage cleaner. Policy: ${Config.values.storagePolicy.deletionPolicy}. MaxAge: ${Config.values.storagePolicy.maxAgeDays} days`
					);
					const cleaner = new StorageCleaner(client.messageProvider);
					cleaner.start();
				}

				client.messageStorage.push(client.messageProvider);
			}

			if (Config.values.messageStorage.includes("text")) {
				client.messageStorage.push(new TextFileMessageStorage(client.name));
			}

			for (const messageStorage of client.messageStorage) {
				try {
					if (messageStorage === client.messageProvider) {
						client.messageProvider.enable(
							!client.manager.sqlitePreflightedUsers.has(client.name)
						);
					} else {
						messageStorage.enable();
					}
				} catch (e: any) {
					log.error(e);
				}
			}
		}

		if (!_.isPlainObject(client.config.sessions)) {
			client.config.sessions = {};
		}

		if (!_.isPlainObject(client.config.clientSettings)) {
			client.config.clientSettings = {};
		}

		if (!_.isPlainObject(client.config.browser)) {
			client.config.browser = {};
		}

		if (client.config.clientSettings.awayMessage) {
			client.awayMessage = client.config.clientSettings.awayMessage;
		}

		client.config.clientSettings.searchEnabled = client.messageProvider?.isEnabled === true;

		client.compileCustomHighlights();

		_.forOwn(client.config.sessions, (session) => {
			if (session.pushSubscription) {
				this.registerPushSubscription(session, session.pushSubscription, true);
			}
		});
	}

	connect() {
		const client = this;

		if (client.networks.length !== 0) {
			throw new Error(`${client.name} is already connected`);
		}

		(client.config.networks || []).forEach((network) => client.connectToNetwork(network, true));

		// Networks are stored directly in the client object
		// We don't need to keep it in the config object
		delete client.config.networks;

		if (client.name) {
			log.info(`User ${colors.bold(client.name)} loaded`);

			// Networks are created instantly, but to reduce server load on startup
			// We randomize the IRC connections and channel log loading
			let delay = client.manager.clients.length * 500;
			client.networks.forEach((network) => {
				setTimeout(() => {
					// Eagerly load history only for the last-active channel:
					// every other channel loads on first open() instead, so a
					// reconnect with many channels doesn't stall on synchronous
					// DB reads (or an idMsg-bumping busy loop over them) before
					// the client can paint. Chat.vue always emits open for the
					// landed channel, so the visible channel is covered too.
					network.channels.forEach((channel) => {
						if (channel.id === client.lastActiveChannel && !channel.historyLoaded) {
							channel.loadMessages(client, network);
						}
					});

					if (!network.userDisconnected && network.irc) {
						network.irc.connect();
					}
				}, delay);

				delay += 1000 + Math.floor(Math.random() * 1000);
			});

			client.fileHash = client.manager.getDataToSave(client).newHash;
		}
	}

	createChannel(attr: Partial<Chan>) {
		const chan = new Chan(attr);
		chan.id = this.idChan++;

		return chan;
	}

	emit<Ev extends keyof ServerToClientEvents>(
		event: Ev,
		...args: Parameters<ServerToClientEvents[Ev]>
	) {
		if (this.manager !== null) {
			this.manager.sockets.in(this.id).emit(event, ...args);
		}
	}

	find(channelId: number) {
		let network: Network | null = null;
		let chan: Chan | null | undefined = null;

		for (const n of this.networks) {
			chan = _.find(n.channels, {id: channelId});

			if (chan) {
				network = n;
				break;
			}
		}

		if (network && chan) {
			return {network, chan};
		}

		return false;
	}

	networkFromConfig(args: Record<string, any>): Network {
		const client = this;

		let channels: Chan[] = [];

		if (Array.isArray(args.channels)) {
			let badChanConf = false;

			args.channels.forEach((chan: ChanConfig) => {
				const type = ChanType[(chan.type || "channel").toUpperCase()];

				if (!chan.name || !type) {
					badChanConf = true;
					return;
				}

				channels.push(
					client.createChannel({
						name: chan.name,
						key: chan.key || "",
						type: type,
						muted: chan.muted,
						pinned: (chan as any).pinned,
					})
				);
			});

			if (badChanConf && client.name) {
				log.warn(
					"User '" +
						client.name +
						"' on network '" +
						String(args.name) +
						"' has an invalid channel which has been ignored"
				);
			}
			// `join` is kept for backwards compatibility when updating from versions <2.0
			// also used by the "connect" window
		} else if (args.join) {
			channels = args.join
				.replace(/,/g, " ")
				.split(/\s+/g)
				.map((chan: string) => {
					if (!chan.match(/^[#&!+]/)) {
						chan = `#${chan}`;
					}

					return client.createChannel({
						name: chan,
					});
				});
		}

		// TODO; better typing for args
		return new Network({
			uuid: args.uuid,
			name: String(
				args.name || (Config.values.lockNetwork ? Config.values.defaults.name : "") || ""
			),
			host: String(args.host || ""),
			port: parseInt(String(args.port), 10),
			tls: !!args.tls,
			userDisconnected: !!args.userDisconnected,
			rejectUnauthorized: !!args.rejectUnauthorized,
			password: String(args.password || ""),
			nick: String(args.nick || ""),
			username: String(args.username || ""),
			realname: String(args.realname || ""),
			leaveMessage: String(args.leaveMessage || ""),
			sasl: String(args.sasl || ""),
			saslAccount: String(args.saslAccount || ""),
			saslPassword: String(args.saslPassword || ""),
			commands: (args.commands as string[]) || [],
			channels: channels,
			ignoreList: args.ignoreList ? (args.ignoreList as IgnoreListItem[]) : [],

			proxyEnabled: !!args.proxyEnabled,
			proxyHost: String(args.proxyHost || ""),
			proxyPort: parseInt(args.proxyPort, 10),
			proxyUsername: String(args.proxyUsername || ""),
			proxyPassword: String(args.proxyPassword || ""),
		});
	}

	connectToNetwork(
		args:
			| Record<keyof NetworkConfig, NetworkConfig[keyof NetworkConfig]>
			| NetworkConfig
			| {host: string; port: number; tls: boolean},
		isStartup = false
	) {
		const client = this;

		// Get channel id for lobby before creating other channels for nicer ids
		const lobbyChannelId = client.idChan++;

		const network = this.networkFromConfig(args);

		// Set network lobby channel id
		network.getLobby().id = lobbyChannelId;

		client.networks.push(network);
		client.emit("network", {
			network: network.getFilteredClone(this.lastActiveChannel, -1),
		});

		if (!network.validate(client)) {
			return;
		}

		(network as NetworkWithIrcFramework).createIrcFramework(client);

		// TODO
		// eslint-disable-next-line @typescript-eslint/no-misused-promises
		events.forEach(async (plugin) => {
			(await import(`./plugins/irc-events/${plugin}`)).default.apply(client, [
				network.irc,
				network,
			]);
		});

		if (network.userDisconnected) {
			network.getLobby().pushMessage(
				client,
				new Msg({
					text: "You have manually disconnected from this network before, use the /connect command to connect again.",
				}),
				true
			);
		} else if (!isStartup) {
			// irc is created in createIrcFramework
			// TODO; fix type
			network.irc!.connect();
		}

		if (!isStartup) {
			client.save();
			network.channels.forEach((channel) => channel.loadMessages(client, network));
		}
	}

	generateToken(callback: (token: string) => void) {
		crypto.randomBytes(64, (err, buf) => {
			if (err) {
				throw err;
			}

			callback(buf.toString("hex"));
		});
	}

	calculateTokenHash(token: string) {
		return crypto.createHash("sha512").update(token).digest("hex");
	}

	replaceSessions(sessions: this["config"]["sessions"]) {
		this.config.sessions = sessions;

		_.forOwn(this.attachedClients, ({token}, socketId) => {
			if (Object.prototype.hasOwnProperty.call(sessions, token)) {
				return;
			}

			const socket = this.manager.sockets.of("/").sockets.get(socketId);

			if (socket) {
				socket.emit("sign-out");
				socket.disconnect();
			}
		});
	}

	updateSession(token: string, ip: string, request: any) {
		const client = this;
		const userAgent = new UAParser(request.headers["user-agent"] || "");
		const browser = userAgent.getBrowser();
		const os = userAgent.getOS();
		let friendlyAgent: string;

		if (browser.name) {
			friendlyAgent = `${browser.name} ${browser.major || ""}`;
		} else {
			friendlyAgent = "Unknown browser";
		}

		if (os.name) {
			friendlyAgent += ` on ${os.name}`;

			if (os.version) {
				friendlyAgent += ` ${os.version}`;
			}
		}

		client.config.sessions[token] = _.assign(client.config.sessions[token], {
			lastUse: Date.now(),
			ip: ip,
			agent: friendlyAgent,
		});

		client.save();
	}

	setPassword(hash: string, callback: (success: boolean) => void) {
		const client = this;

		const oldHash = client.config.password;
		client.config.password = hash;
		client.manager.saveUser(client, function (err) {
			if (err) {
				// If user file fails to write, reset it back
				client.config.password = oldHash;
				return callback(false);
			}

			return callback(true);
		});
	}

	input(data: {target: number; text: string; replyTo?: string}) {
		const client = this;
		const text: string = data.text;

		// This is either a normal message or a command escaped with a leading '/'
		const isMessage = text.charAt(0) !== "/" || text.charAt(1) === "/";

		// Networks supporting draft/multiline take the whole message as a single
		// batch, everything else has to be sent one line at a time.
		if (isMessage && text.includes("\n")) {
			const target = client.find(data.target);

			if (target && target.network.irc?.network.cap.isEnabled("draft/multiline")) {
				client.inputLine(data);
				return;
			}
		}

		text.split("\n").forEach((line) => {
			data.text = line;
			client.inputLine(data);
		});
	}

	inputLine(data: {target: number; text: string; replyTo?: string}) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		// Sending a message to a channel is higher priority than merely opening one
		// so that reloading the page will open this channel
		this.lastActiveChannel = target.chan.id;

		let text: string = data.text;

		// This is either a normal message or a command escaped with a leading '/'
		if (text.charAt(0) !== "/" || text.charAt(1) === "/") {
			if (target.chan.type === ChanType.LOBBY) {
				target.chan.pushMessage(
					this,
					new Msg({
						type: MessageType.ERROR,
						text: "Messages can not be sent to lobbies.",
					})
				);
				return;
			}

			text = "say " + text.replace(/^\//, "");
		} else {
			text = text.substring(1);
		}

		const args = text.split(" ");
		const cmd = args?.shift()?.toLowerCase() || "";

		const irc = target.network.irc;
		const connected = irc?.connected;

		const emitFailureDisconnected = () => {
			target.chan.pushMessage(
				this,
				new Msg({
					type: MessageType.ERROR,
					text: "You are not connected to the IRC network, unable to send your command.",
				})
			);
		};

		const plugin = inputs.userInputs.get(cmd);

		if (plugin) {
			if (!connected && !plugin.allowDisconnected) {
				emitFailureDisconnected();
				return;
			}

			plugin.input.apply(client, [
				target.network,
				target.chan,
				cmd,
				args,
				{replyTo: data.replyTo},
			]);
			return;
		}

		const extPlugin = inputs.pluginCommands.get(cmd);

		if (extPlugin) {
			if (!connected && !extPlugin.allowDisconnected) {
				emitFailureDisconnected();
				return;
			}

			extPlugin.input(
				new PublicClient(client, extPlugin.packageInfo),
				{network: target.network, chan: target.chan},
				cmd,
				args
			);
			return;
		}

		if (!connected) {
			emitFailureDisconnected();
			return;
		}

		// TODO: fix
		irc!.raw(text);
	}

	compileCustomHighlights() {
		// Scripts that do not delimit words with spaces or punctuation (CJK, Thai,
		// Lao, Khmer, Myanmar, ...). Tokens containing such characters can appear in
		// the middle of a run of text with no boundary around them, so they are
		// matched as a plain substring instead of being wrapped in word boundaries.
		const noWordBoundary =
			/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

		function compileHighlightRegex(customHighlightString: string) {
			if (typeof customHighlightString !== "string") {
				return null;
			}

			// Ensure we don't have empty strings in the list of highlights
			const highlightsTokens = customHighlightString
				.split(",")
				.map((highlight) => escapeRegExp(highlight.trim()))
				.filter((highlight) => highlight.length > 0);

			if (highlightsTokens.length === 0) {
				return null;
			}

			// Split tokens into those that need word boundaries (e.g. "foo", which
			// should not match "football") and those that must match anywhere
			// because their script has no word boundaries (e.g. "天気").
			const boundaryTokens: string[] = [];
			const substringTokens: string[] = [];

			for (const token of highlightsTokens) {
				(noWordBoundary.test(token) ? substringTokens : boundaryTokens).push(token);
			}

			const alternatives: string[] = [];

			if (boundaryTokens.length > 0) {
				alternatives.push(
					`(?:^|[ .,+!?|/:<>(){}'"@&~-])(?:${boundaryTokens.join(
						"|"
					)})(?:$|[ .,+!?|/:<>(){}'"-])`
				);
			}

			if (substringTokens.length > 0) {
				alternatives.push(`(?:${substringTokens.join("|")})`);
			}

			return new RegExp(alternatives.join("|"), "i");
		}

		this.highlightRegex = compileHighlightRegex(this.config.clientSettings.highlights);
		this.highlightExceptionRegex = compileHighlightRegex(
			this.config.clientSettings.highlightExceptions
		);
	}

	more(data) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return null;
		}

		const chan = target.chan;
		let messages: Msg[] = [];
		let index: number;

		// If client requests -1, send last 100 messages
		if (data.lastId < 0) {
			index = chan.messages.length;
		} else {
			index = chan.messages.findIndex((val) => val.id === data.lastId);
		}

		// If requested id is not found, an empty array will be sent
		if (index > 0) {
			let startIndex = index;

			if (data.condensed) {
				// Limit to 1000 messages (that's 10x normal limit)
				const indexToStop = Math.max(0, index - 1000);
				let realMessagesLeft = 100;

				for (let i = index - 1; i >= indexToStop; i--) {
					startIndex--;

					// Do not count condensed messages towards the 100 messages
					if (condensedTypes.has(chan.messages[i].type)) {
						continue;
					}

					// Count up actual 100 visible messages
					if (--realMessagesLeft === 0) {
						break;
					}
				}
			} else {
				startIndex = Math.max(0, index - 100);
			}

			messages = chan.messages.slice(startIndex, index);
		}

		if (index <= 0 && isMessageId(data.storageId)) {
			// Anchor unknown in memory (or memory exhausted at the anchor):
			// page backwards from the stable storage id instead of stalling.
			// Without this, channels trimmed server-side would dead-end the
			// moment the user scrolls past what's cached. The client dedupes
			// any overlap by storageId (see socket-events/more.ts), so the
			// window is returned whole - unlike time-anchored paging, no
			// boundary row needs trimming here.
			const batchSize = data.condensed ? 1000 : 100;
			const result = client.getStoredMessageWindow(target, data.storageId, batchSize, 0);

			if (!result) {
				return null;
			}

			messages = result.messages;

			return {
				chan: chan.id,
				messages: messages,
				moreHistoryAvailable: result.hasMoreBefore,
			};
		}

		return {
			chan: chan.id,
			messages: messages,
			totalMessages: chan.messages.length,
		};
	}

	private getStoredMessageWindow(
		target: {network: Network; chan: Chan},
		storageId: unknown,
		before: number,
		after: number
	) {
		if (!isMessageId(storageId) || !this.messageProvider?.isEnabled) {
			return null;
		}

		return this.messageProvider.getMessagesAround(
			target.network,
			target.chan,
			storageId,
			before,
			after,
			() => this.idMsg++
		);
	}

	historyAround(data) {
		const target = this.find(data.target);

		if (!target) {
			return null;
		}

		const stored = this.getStoredMessageWindow(target, data.storageId, 50, 50);

		if (stored) {
			return {
				chan: target.chan.id,
				messages: stored.messages,
				hasMoreBefore: stored.hasMoreBefore,
				hasMoreAfter: stored.hasMoreAfter,
			};
		}

		const index = isMessageId(data.msgId)
			? target.chan.messages.findIndex((message) => message.id === data.msgId)
			: -1;

		if (index < 0) {
			return {
				chan: target.chan.id,
				messages: [],
				hasMoreBefore: false,
				hasMoreAfter: false,
			};
		}

		const start = Math.max(0, index - 50);
		const end = Math.min(target.chan.messages.length, index + 51);

		return {
			chan: target.chan.id,
			messages: target.chan.messages.slice(start, end),
			hasMoreBefore: start > 0,
			hasMoreAfter: end < target.chan.messages.length,
		};
	}

	historyNewer(data) {
		const target = this.find(data.target);

		if (!target) {
			return null;
		}

		const index = isMessageId(data.lastId)
			? target.chan.messages.findIndex((message) => message.id === data.lastId)
			: -1;

		if (index >= 0) {
			const end = Math.min(target.chan.messages.length, index + 101);

			return {
				chan: target.chan.id,
				messages: target.chan.messages.slice(index + 1, end),
				hasMoreAfter: end < target.chan.messages.length,
			};
		}

		const stored = this.getStoredMessageWindow(target, data.storageId, 0, 100);

		return stored
			? {
					chan: target.chan.id,
					messages: stored.messages,
					hasMoreAfter: stored.hasMoreAfter,
				}
			: null;
	}

	historyLatest(data) {
		const result = this.more({target: data.target, lastId: -1, condensed: false});
		return result?.totalMessages === undefined ? null : result;
	}

	clearHistory(data) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		target.chan.messages = [];
		target.chan.unread = 0;
		target.chan.highlight = 0;
		target.chan.firstUnread = 0;

		client.emit("history:clear", {
			target: target.chan.id,
		});

		if (!target.chan.isLoggable()) {
			return;
		}

		for (const messageStorage of this.messageStorage) {
			try {
				messageStorage.deleteChannel(target.network, target.chan);
			} catch (e: any) {
				log.error(e);
			}
		}
	}

	async search(query: SearchQuery): Promise<SearchResponse> {
		if (!this.messageProvider?.isEnabled) {
			return {
				...query,
				results: [],
				hasMore: false,
			};
		}

		if (this.searchInProgress) {
			throw new Error("A search is already in progress");
		}

		this.searchInProgress = true;

		try {
			return await this.messageProvider.searchInWorker(query);
		} finally {
			this.searchInProgress = false;
		}
	}

	flushMessageStorage(): void {
		for (const storage of this.messageStorage) {
			const flushable = storage as {flushBatch?: () => void};

			if (typeof flushable.flushBatch === "function") {
				flushable.flushBatch();
			}
		}
	}

	open(socketId: string, target: number) {
		// Due to how socket.io works internally, normal events may arrive later than
		// the disconnect event, and because we can't control this timing precisely,
		// process this event normally even if there is no attached client anymore.
		const attachedClient =
			this.attachedClients[socketId] ||
			({} as Record<string, (typeof this.attachedClients)[0]>);

		// Opening a window like settings
		if (target === null) {
			attachedClient.openChannel = -1;
			return;
		}

		const targetNetChan = this.find(target);

		if (!targetNetChan) {
			return;
		}

		targetNetChan.chan.unread = 0;
		targetNetChan.chan.highlight = 0;

		if (targetNetChan.chan.messages.length > 0) {
			targetNetChan.chan.firstUnread =
				targetNetChan.chan.messages[targetNetChan.chan.messages.length - 1].id;
		}

		// Lazy per-channel history load (see connect()): the first open of
		// a channel whose history was never loaded pulls it from storage,
		// which re-emits it via "more" for the client to prepend.
		if (!targetNetChan.chan.historyLoaded) {
			targetNetChan.chan.loadMessages(this, targetNetChan.network);
		}

		attachedClient.openChannel = targetNetChan.chan.id;
		this.lastActiveChannel = targetNetChan.chan.id;

		this.emit("open", targetNetChan.chan.id);
	}

	sortChannels(netid: SharedNetwork["uuid"], order: SharedChan["id"][]) {
		const network = _.find(this.networks, {uuid: netid});

		if (!network) {
			return;
		}

		network.channels.sort((a, b) => {
			// Always sort lobby to the top regardless of what the client has sent
			// Because there's a lot of code that presumes channels[0] is the lobby
			if (a.type === ChanType.LOBBY) {
				return -1;
			} else if (b.type === ChanType.LOBBY) {
				return 1;
			}

			return order.indexOf(a.id) - order.indexOf(b.id);
		});
		this.save();
		// Sync order to connected clients
		this.emit("sync_sort:channels", {
			network: network.uuid,
			order: network.channels.map((obj) => obj.id),
		});
	}

	sortNetworks(order: SharedNetwork["uuid"][]) {
		this.networks.sort((a, b) => order.indexOf(a.uuid) - order.indexOf(b.uuid));
		this.save();
		// Sync order to connected clients
		this.emit("sync_sort:networks", {
			order: this.networks.map((obj) => obj.uuid),
		});
	}

	names(data: {target: number}) {
		const client = this;
		const target = client.find(data.target);

		if (!target) {
			return;
		}

		client.emit("names", {
			id: target.chan.id,
			users: target.chan.getSortedUsers(target.network.irc),
		});
	}

	part(network: Network, chan: Chan) {
		const client = this;
		client.massEventAggregator.cleanup(chan.id);

		if (chan.type === ChanType.QUERY) {
			network.removeMonitor(chan.name);
		}

		network.channels = _.without(network.channels, chan);
		client.mentions = client.mentions.filter((msg) => !(msg.chanId === chan.id));
		chan.destroy();
		client.save();
		client.emit("part", {
			chan: chan.id,
		});
	}

	quit(signOut?: boolean) {
		let storageClosedCleanly = true;
		const sockets = this.manager.sockets.sockets;
		const room = sockets.adapter.rooms.get(this.id);

		if (room) {
			for (const user of room) {
				const socket = sockets.sockets.get(user);

				if (socket) {
					if (signOut) {
						socket.emit("sign-out");
					}

					socket.disconnect();
				}
			}
		}

		this.networks.forEach((network) => {
			for (const channel of network.channels) {
				this.massEventAggregator.cleanup(channel.id);
			}

			network.quit();
			network.destroy();
		});

		for (const messageStorage of this.messageStorage) {
			try {
				messageStorage.close();
			} catch (e: any) {
				storageClosedCleanly = false;
				log.error(e);
			}
		}

		return storageClosedCleanly;
	}

	clientAttach(socketId: string, token: string) {
		const client = this;

		if (client.awayMessage && _.size(client.attachedClients) === 0) {
			client.networks.forEach(function (network) {
				// Only remove away on client attachment if
				// there is no away message on this network
				if (network.irc && !network.awayMessage) {
					network.irc.raw("AWAY");
				}
			});
		}

		const openChannel = client.lastActiveChannel;
		client.attachedClients[socketId] = {token, openChannel};
	}

	clientDetach(socketId: string) {
		const client = this;

		delete this.attachedClients[socketId];

		if (client.awayMessage && _.size(client.attachedClients) === 0) {
			client.networks.forEach(function (network) {
				// Only set away on client deattachment if
				// there is no away message on this network
				if (network.irc && !network.awayMessage) {
					network.irc.raw("AWAY", client.awayMessage);
				}
			});
		}
	}

	// TODO: type session to this.attachedClients
	registerPushSubscription(session: any, subscription: PushSubscriptionJSON, noSave = false) {
		if (
			!_.isPlainObject(subscription) ||
			typeof subscription.endpoint !== "string" ||
			!/^https:\/\//.test(subscription.endpoint) ||
			subscription.endpoint.length > 4096 ||
			!_.isPlainObject(subscription.keys) ||
			!subscription.keys || // TS compiler doesn't understand isPlainObject
			typeof subscription.keys.p256dh !== "string" ||
			subscription.keys.p256dh.length > 256 ||
			typeof subscription.keys.auth !== "string" ||
			subscription.keys.auth.length > 256
		) {
			session.pushSubscription = null;
			return;
		}

		const data = {
			endpoint: subscription.endpoint,
			keys: {
				p256dh: subscription.keys.p256dh,
				auth: subscription.keys.auth,
			},
		};

		session.pushSubscription = data;

		if (!noSave) {
			this.save();
		}

		return data;
	}

	unregisterPushSubscription(token: string) {
		this.config.sessions[token].pushSubscription = undefined;
		this.save();
	}

	save = _.debounce(
		function SaveClient(this: Client) {
			if (Config.values.public) {
				return;
			}

			const client = this;
			client.manager.saveUser(client);
		},
		5000,
		{maxWait: 20000}
	);
}

export default Client;

function isMessageId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// TODO: this should exist elsewhere?
export type IrcEventHandler = (
	this: Client,
	irc: NetworkWithIrcFramework["irc"],
	network: NetworkWithIrcFramework
) => void;
