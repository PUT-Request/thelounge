import Msg from "../../models/msg";
import LinkPrefetch from "./link";
import {collectPlaybackMessage} from "./chathistory";
import {cleanIrcMessage, normalizeAccountName} from "../../../shared/irc";
import {IrcEventHandler} from "../../client";
import Chan, {historyDedupeKey} from "../../models/chan";
import User from "../../models/user";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";
import {MessageEventArgs} from "irc-framework";
import Config from "../../config";
import log from "../../log";
import {tryDecryptFishMessage} from "../../utils/fish";
import {handleDH1080Message, isDH1080Message} from "./dh1080";

const nickRegExp = /(?:\x03[0-9]{1,2}(?:,[0-9]{1,2})?)?([\p{Letter}\p{Number}_[\]\\`^{|}-]+)/gu;

type HandleInput = {
	nick: string;
	hostname: string;
	ident: string;
	target: string;
	type: MessageType;
	time?: number;
	text?: string;
	from_server?: boolean;
	message: string;
	group?: string;
	tags?: {[key: string]: string};
	msgid?: string;
	/** https://ircv3.net/specs/client-tags/channel-context */
	channelContext?: string;
	/** https://ircv3.net/specs/client-tags/reply */
	replyTo?: string;
	multiline?: boolean;
	/** IRCv3 account-tag value for the sender, if present */
	account?: unknown;
	/** Set by irc-framework when the message arrived inside a BATCH */
	batch?: {
		id?: string;
		type?: string;
		params?: unknown[];
	};
};

function convertForHandle(type: MessageType, data: MessageEventArgs): HandleInput {
	return {
		...data,
		type: type,
		msgid: data.tags?.msgid,
		channelContext: data.tags?.["+channel-context"],
		replyTo: data.tags?.["+reply"],
		multiline: data.multiline,
	};
}

export default <IrcEventHandler>function (irc, network) {
	const client = this;

	irc.on("notice", function (data) {
		handleMessage(convertForHandle(MessageType.NOTICE, data));
	});

	irc.on("action", function (data) {
		handleMessage(convertForHandle(MessageType.ACTION, data));
	});

	irc.on("privmsg", function (data) {
		handleMessage(convertForHandle(MessageType.MESSAGE, data));
	});

	irc.on("wallops", function (data) {
		data.from_server = true;
		handleMessage(convertForHandle(MessageType.WALLOPS, data));
	});

	function handleMessage(data: HandleInput) {
		let chan: Chan | undefined;
		let from: User;
		let highlight = false;
		let showInActive = false;
		const self = network.casefold(data.nick) === network.casefold(irc.user.nick);

		// Some servers send messages without any nickname
		if (!data.nick) {
			data.from_server = true;
			data.nick = data.hostname || network.host;
		}

		// FiSH DH1080 key exchange: consume the protocol notice so it never
		// shows up as a wall of base64 in the window.
		if (
			Config.values.fish.enabled &&
			Config.values.fish.allowKeyExchange &&
			data.type === MessageType.NOTICE &&
			isDH1080Message(data.message)
		) {
			const targetIsSelf = network.casefold(data.target) === network.casefold(irc.user.nick);
			const currentChan = network.getChannel(targetIsSelf ? data.nick : data.target);

			if (
				handleDH1080Message(
					client,
					network,
					data.nick,
					data.target,
					data.message,
					currentChan
				)
			) {
				return;
			}
		}

		// IRCv3 chathistory playback: batched messages carry the authoritative
		// target in the batch params. They are history, not live traffic, so
		// they never bump unread/highlight state.
		const playbackTarget =
			data.batch?.type === "chathistory" &&
			Array.isArray(data.batch.params) &&
			typeof data.batch.params[0] === "string"
				? data.batch.params[0]
				: undefined;
		const isPlayback = playbackTarget !== undefined;

		// Check if the sender is in our ignore list
		const shouldIgnore = !self && network.isIgnoredUser(data);

		if (isPlayback) {
			chan = network.getChannel(playbackTarget);

			if (typeof chan === "undefined") {
				// Joined state changed mid-fetch (parted/removed), drop it
				return;
			}

			if (shouldIgnore) {
				return;
			}

			from = chan.getUser(data.nick);
		} else if (
			data.from_server &&
			(!data.target ||
				!network.getChannel(data.target) ||
				network.getChannel(data.target)?.type !== ChanType.CHANNEL)
		) {
			// Server messages that aren't targeted at a channel go to the server window
			chan = network.getLobby();
			from = chan.getUser(data.nick);
		} else {
			if (shouldIgnore) {
				return;
			}

			let target = data.target;

			// If the message is targeted at us, use sender as target instead
			if (network.casefold(target) === network.casefold(irc.user.nick)) {
				target = data.nick;
			}

			// +channel-context: route private messages to the specified channel
			// https://ircv3.net/specs/client-tags/channel-context
			if (data.channelContext && network.casefold(target) === network.casefold(data.nick)) {
				const contextChan = network.getChannel(data.channelContext);

				if (
					contextChan &&
					contextChan.type === ChanType.CHANNEL &&
					contextChan.findUser(data.nick)
				) {
					chan = contextChan;
				}
			}

			if (!chan) {
				chan = network.getChannel(target);
			}

			if (typeof chan === "undefined") {
				// Encrypted notices need a query window so the key can be matched
				const hasFishKey = Config.values.fish.enabled && !!network.fishKeyFor(target);

				// Send notices that are not targeted at us into the server window
				if (data.type === MessageType.NOTICE && !hasFishKey) {
					showInActive = true;
					chan = network.getLobby();
				} else {
					chan = client.createChannel({
						type: ChanType.QUERY,
						name: target,
					});

					client.emit("join", {
						network: network.uuid,
						chan: chan.getFilteredClone(true),
						shouldOpen: false,
						index: network.addChannel(chan),
					});
					client.save();
					chan.loadMessages(client, network);
				}
			}

			from = chan.getUser(data.nick);

			// Query messages (unless self or muted) always highlight
			if (chan.type === ChanType.QUERY) {
				highlight = !self;
			} else if (chan.type === ChanType.CHANNEL) {
				from.lastMessage = data.time || Date.now();
			}
		}

		// FiSH: transparently decrypt messages in channels/queries that have a key
		if (Config.values.fish.enabled && chan?.blowfishKey) {
			const decrypted = tryDecryptFishMessage(data.message, chan.blowfishKey);

			if (decrypted) {
				data.message = decrypted.text;
				chan.blowfishMode = decrypted.mode;
			}
		}

		// https://ircv3.net/specs/extensions/bot-mode
		if (data.tags && "bot" in data.tags) {
			from.isBot = true;
		}

		// IRCv3 account-tag: track the sender's services account
		const senderAccount = normalizeAccountName(data.account);

		if (senderAccount !== undefined) {
			from.account = senderAccount;
		}

		// msg is constructed down here because `from` is being copied in the constructor
		const msg = new Msg({
			type: data.type,
			time: data.time ? new Date(data.time) : undefined,
			text: data.message,
			self: self,
			from: from,
			highlight: highlight,
			users: [],
			msgid: data.msgid,
			replyTo: data.replyTo,
			multiline: data.multiline,
		});

		if (data.replyTo && chan) {
			const parentMsg = chan.messages.find((m) => m.msgid === data.replyTo);

			if (parentMsg) {
				msg.replyToNick = parentMsg.from?.nick;
				const cleanReplyToText = parentMsg.text
					? cleanIrcMessage(parentMsg.text)
					: parentMsg.text;
				msg.replyToText = cleanReplyToText?.substring(0, 200);

				// Replies to our own messages should highlight like a mention
				if (parentMsg.self && !msg.self) {
					msg.highlight = true;
				}
			}
		}

		if (showInActive) {
			msg.showInActive = true;
		}

		// CHATHISTORY playback must not duplicate messages we already have
		// (live traffic, ZNC or sqlite loads covering the same window)
		if (
			isPlayback &&
			chan.messages.some((m) => historyDedupeKey(m) === historyDedupeKey(msg))
		) {
			return;
		}

		// Members of a user-initiated BEFORE fetch accumulate server-side
		// and are delivered as one prepend; anything else flows normally.
		if (isPlayback && collectPlaybackMessage(network, chan, msg, data.batch?.id)) {
			return;
		}

		// remove IRC formatting for custom highlight testing
		const cleanMessage = cleanIrcMessage(data.message);

		// Self messages in channels are never highlighted
		// Non-self messages are highlighted as soon as the nick is detected.
		// Playback is history: it never highlights.
		if (!isPlayback && !msg.highlight && !msg.self) {
			msg.highlight = network.highlightRegex?.test(data.message);

			// If we still don't have a highlight, test against custom highlights if there's any
			if (!msg.highlight && client.highlightRegex) {
				msg.highlight = client.highlightRegex.test(cleanMessage);
			}
		}

		// if highlight exceptions match, do not highlight at all
		if (msg.highlight && client.highlightExceptionRegex) {
			msg.highlight = !client.highlightExceptionRegex.test(cleanMessage);
		}

		if (data.group) {
			msg.statusmsgGroup = data.group;
		}

		let match: RegExpExecArray | null;

		while ((match = nickRegExp.exec(data.message))) {
			if (chan.findUser(match[1])) {
				msg.users.push(match[1]);
			}
		}

		// No prefetch URLs unless are simple MESSAGE or ACTION types.
		// Playback is history: prefetching dozens of old links at once
		// would hammer networks for content nobody is looking at.
		if (!isPlayback && [MessageType.MESSAGE, MessageType.ACTION].includes(data.type)) {
			LinkPrefetch(client, chan, msg, cleanMessage);
		}

		chan.pushMessage(client, msg, !msg.self && !isPlayback);

		// Notification and mention payloads copy storageId rather than retaining
		// the message object. Make highlighted messages durable before those
		// payloads are constructed so their jump target survives a restart.
		if (!isPlayback && msg.highlight && !Config.values.public) {
			try {
				client.flushMessageStorage();
			} catch (error: unknown) {
				log.error(
					`Failed to persist highlighted message: ${
						error instanceof Error ? error.message : String(error)
					}`
				);
			}
		}

		// Do not send notifications if the channel is muted or for messages older than 15 minutes (znc buffer for example).
		// Playback never notifies.
		if (
			!isPlayback &&
			!chan.muted &&
			msg.highlight &&
			(!data.time || data.time > Date.now() - 900000)
		) {
			let title = chan.name;
			// Notifications are single line, so preview the first line that has text
			let body = cleanMessage.includes("\n")
				? (cleanMessage.split("\n").find((line) => line.trim().length > 0) ?? cleanMessage)
				: cleanMessage;

			if (msg.type === MessageType.ACTION) {
				// For actions, do not include colon in the message
				body = `${data.nick} ${body}`;
			} else if (chan.type !== ChanType.QUERY) {
				// In channels, prepend sender nickname to the message
				body = `${data.nick}: ${body}`;
			}

			// If a channel is active on any client, highlight won't increment and notification will say (0 mention)
			if (chan.highlight > 0) {
				title += ` (${chan.highlight} ${
					chan.type === ChanType.QUERY ? "new message" : "mention"
				}${chan.highlight > 1 ? "s" : ""})`;
			}

			if (chan.highlight > 1) {
				body += `\n\n… and ${chan.highlight - 1} other message${
					chan.highlight > 2 ? "s" : ""
				}`;
			}

			client.manager.webPush.push(
				client,
				{
					type: "notification",
					chanId: chan.id,
					msgId: msg.id,
					storageId: msg.storageId,
					timestamp: data.time || Date.now(),
					title: title,
					body: body,
				},
				true
			);
		}

		// Keep track of all mentions in channels for this client.
		// Playback is history: it never creates mentions.
		if (!isPlayback && msg.highlight && chan.type === ChanType.CHANNEL) {
			client.mentions.push({
				chanId: chan.id,
				msgId: msg.id,
				storageId: msg.storageId,
				type: msg.type,
				time: msg.time,
				text: msg.text,
				from: msg.from,
			});

			if (client.mentions.length > 100) {
				client.mentions.splice(0, client.mentions.length - 100);
			}
		}
	}
};
