import {PluginInputHandler} from "./index";
import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";
import {dh1080Create, dh1080Pack, type DH1080Ctx} from "../../utils/dh1080";
import Config from "../../config";

const commands = ["keyexchange", "ke"];

const input: PluginInputHandler = function (network, chan, _cmd, args) {
	if (!Config.values.fish.enabled) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "FiSH encryption is disabled on this server.",
			})
		);
		return true;
	}

	if (!Config.values.fish.allowKeyExchange) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "DH1080 key exchange is disabled on this server.",
			})
		);
		return true;
	}

	const irc = network.irc;

	if (!irc?.connected) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "Not connected to IRC server.",
			})
		);
		return true;
	}

	if (args.length === 0) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "Usage: /keyexchange [cbc|ecb] <nick>",
			})
		);
		return true;
	}

	let targetNick: string;
	let mode: "cbc" | "ecb" | undefined;

	if (args.length === 1) {
		targetNick = args[0].trim();
	} else {
		const modeArg = args[0].toLowerCase();

		if (modeArg === "cbc" || modeArg === "ecb") {
			mode = modeArg;
			targetNick = args[1].trim();
		} else {
			targetNick = args[0].trim();
		}
	}

	if (!targetNick) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "Usage: /keyexchange [cbc|ecb] <nick>",
			})
		);
		return true;
	}

	const targetLower = network.casefold(targetNick);

	if (!network.dh1080Pending) {
		network.dh1080Pending = new Map<string, DH1080Ctx>();
	}

	if (network.dh1080Pending.has(targetLower)) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: `Key exchange with ${targetNick} already in progress.`,
			})
		);
		return true;
	}

	const ctx: DH1080Ctx = dh1080Create();
	network.dh1080Pending.set(targetLower, ctx);

	if (mode) {
		if (!network.dh1080PendingModes) {
			network.dh1080PendingModes = new Map<string, "cbc" | "ecb">();
		}

		network.dh1080PendingModes.set(targetLower, mode);
	}

	const initMsg = dh1080Pack(ctx, false);
	irc.notice(targetNick, mode === "cbc" ? `${initMsg} CBC` : initMsg);

	const modeText = mode ? ` (${mode.toUpperCase()} mode)` : "";
	chan.pushMessage(
		this,
		new Msg({
			type: MessageType.NOTICE,
			text: `Key exchange initiated with ${targetNick}${modeText}. Waiting for DH1080_FINISH response...`,
		})
	);

	// Clean up the pending exchange if the other side never answers
	setTimeout(() => {
		if (network.dh1080Pending?.has(targetLower)) {
			network.dh1080Pending.delete(targetLower);
			network.dh1080PendingModes?.delete(targetLower);

			chan.pushMessage(
				this,
				new Msg({
					type: MessageType.NOTICE,
					text: `Key exchange with ${targetNick} timed out.`,
				})
			);
		}
	}, 120 * 1000).unref();

	return true;
};

export default {
	commands,
	input,
};
