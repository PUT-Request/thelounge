import {PluginInputHandler} from "./index";
import Msg from "../../models/msg";
import {MessageType} from "../../../shared/types/msg";
import {ChanType} from "../../../shared/types/chan";
import type {FishMode} from "../../utils/fish";
import Config from "../../config";

const commands = ["blow"];

const MAX_KEY_LENGTH = 100;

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

	if (chan.type !== ChanType.CHANNEL && chan.type !== ChanType.QUERY) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: "FiSH keys can only be set for channels and queries.",
			})
		);
		return true;
	}

	const folded = network.casefold(chan.name);

	if (args.length === 0) {
		if (chan.blowfishKey) {
			const mode = (chan.blowfishMode || "ecb").toUpperCase();
			chan.pushMessage(
				this,
				new Msg({
					type: MessageType.NOTICE,
					text: `FiSH: Key is set for ${chan.name} (${mode} mode). Use /blow off to clear.`,
				})
			);
		} else {
			chan.pushMessage(
				this,
				new Msg({
					type: MessageType.NOTICE,
					text: `FiSH: No key set for ${chan.name}. Use /blow <key> [ecb|cbc] to set.`,
				})
			);
		}

		return true;
	}

	const sub = args.join(" ").trim();

	if (!sub) {
		return true;
	}

	if (sub.toLowerCase() === "off" || sub.toLowerCase() === "clear") {
		const keyMap = {...network.fishKeys};
		delete keyMap[folded];
		network.fishKeys = keyMap;

		const modeMap = {...network.fishKeyModes};
		delete modeMap[folded];
		network.fishKeyModes = modeMap;

		network.applyFishKey(chan);
		this.save();

		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.NOTICE,
				text: `FiSH: Key cleared for ${chan.name}.`,
			})
		);
		return true;
	}

	const parts = sub.split(/\s+/);
	const key = parts[0];
	const modeArg = parts[1]?.toLowerCase();
	let mode: FishMode = "ecb";

	if (modeArg === "cbc" || modeArg === "ecb") {
		mode = modeArg;
	} else if (modeArg) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: `FiSH: Invalid mode "${modeArg}". Use "ecb" or "cbc".`,
			})
		);
		return true;
	}

	if (!key || key.length > MAX_KEY_LENGTH) {
		chan.pushMessage(
			this,
			new Msg({
				type: MessageType.ERROR,
				text: `FiSH: Keys must be between 1 and ${MAX_KEY_LENGTH} characters.`,
			})
		);
		return true;
	}

	network.fishKeys = {...network.fishKeys, [folded]: key};
	network.fishKeyModes = {...network.fishKeyModes, [folded]: mode};
	network.applyFishKey(chan);
	this.save();

	chan.pushMessage(
		this,
		new Msg({
			type: MessageType.NOTICE,
			text: `FiSH: Key set for ${chan.name} (${mode.toUpperCase()} mode).`,
		})
	);
	return true;
};

export default {
	commands,
	input,
};
