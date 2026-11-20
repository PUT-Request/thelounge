/* eslint-disable @typescript-eslint/no-require-imports */
import path from "path";
import fs, {Stats} from "fs";
import os from "os";
import _ from "lodash";
import colors from "./colors";
import {SearchOptions} from "ldapts";

import log from "./log";
import Helper from "./helper";
import Utils from "./command-line/utils";
import Network from "./models/network";
import {DefaultTorrentSiteInfo, TorrentSite, TorrentSiteInfo} from "../shared/types/chan";

// TODO: Type this
export type WebIRC = {
	[key: string]: any;
};

type Https = {
	enable: boolean;
	key: string;
	certificate: string;
	ca: string;
};

type FileUpload = {
	enable: boolean;
	maxFileSize: number;
	baseUrl?: string;
	externalUploadOrigins: string[];
};

export type Defaults = Pick<
	Network,
	| "name"
	| "host"
	| "port"
	| "password"
	| "tls"
	| "rejectUnauthorized"
	| "nick"
	| "username"
	| "realname"
	| "leaveMessage"
	| "sasl"
	| "saslAccount"
	| "saslPassword"
> & {
	join: string;
};

type Identd = {
	enable: boolean;
	port: number;
};

type SearchDN = {
	rootDN: string;
	rootPassword: string;
	filter: string;
	base: string;
	scope: SearchOptions["scope"];
};

type Ldap = {
	enable: boolean;
	url: string;
	tlsOptions: any;
	primaryKey: string;
	searchDN: SearchDN;
	baseDN?: string;
};

type TlsOptions = any;

type Debug = {
	ircFramework: boolean;
	raw: boolean;
};

type StoragePolicy = {
	enabled: boolean;
	maxAgeDays: number;
	deletionPolicy: "statusOnly" | "everything";
};

type MassEventDetection = {
	enable: boolean;
	threshold: number;
	windowMs: number;
	cooldownMs: number;
	maxDurationMs: number;
	refreshNamesAfter: boolean;
};

type TorrentSites = TorrentSite[];

type TorrentSitesInfo = TorrentSiteInfo[];

type FishConfig = {
	enabled: boolean;
	allowKeyExchange: boolean;
};

export type ConfigType = {
	public: boolean;
	host: string | undefined;
	port: number;
	bind: string | undefined;
	disableUpdateCheck: boolean;
	reverseProxy: boolean;
	maxHistory: number;
	https: Https;
	theme: string;
	prefetch: boolean;
	disableMediaPreview: boolean;
	prefetchStorage: boolean;
	prefetchMaxImageSize: number;
	prefetchMaxSearchSize: number;
	prefetchTimeout: number;
	fileUpload: FileUpload;
	allowFileUploadBackendSelection: boolean;
	maskFileHost: boolean;
	transports: string[];
	leaveMessage: string;
	defaults: Defaults;
	lockNetwork: boolean;
	messageStorage: string[];
	storagePolicy: StoragePolicy;
	massEventDetection: MassEventDetection;
	useHexIp: boolean;
	webirc?: WebIRC;
	defaultTorrentSiteInfo: DefaultTorrentSiteInfo;
	torrentSites?: TorrentSites;
	torrentSitesInfo?: TorrentSitesInfo;
	identd: Identd;
	oidentd?: string;
	ldap: Ldap;
	fish: FishConfig;
	debug: Debug;
	themeColor: string;
};

class Config {
	values = require(
		path.resolve(path.join(__dirname, "..", "defaults", "config.js"))
	) as ConfigType;
	#homePath = "";

	getHomePath() {
		return this.#homePath;
	}

	getConfigPath() {
		return path.join(this.#homePath, "config.js");
	}

	getUserLogsPath() {
		return path.join(this.#homePath, "logs");
	}

	getStoragePath() {
		return path.join(this.#homePath, "storage");
	}

	getFileUploadPath() {
		return path.join(this.#homePath, "uploads");
	}

	getUsersPath() {
		return path.join(this.#homePath, "users");
	}

	getUserConfigPath(name: string) {
		return path.join(this.getUsersPath(), `${name}.json`);
	}

	getClientCertificatesPath() {
		return path.join(this.#homePath, "certificates");
	}

	getPackagesPath() {
		return path.join(this.#homePath, "packages");
	}

	getPackageModulePath(packageName: string) {
		return path.join(this.getPackagesPath(), "node_modules", packageName);
	}

	getDefaultNick() {
		if (!this.values.defaults.nick) {
			return "thelounge";
		}

		return this.values.defaults.nick.replace(/%/g, () =>
			Math.floor(Math.random() * 10).toString()
		);
	}

	private normalizeTorrentSite(
		site: TorrentSite,
		defaultSiteInfo: DefaultTorrentSiteInfo
	): TorrentSiteInfo {
		const normalized = {
			...defaultSiteInfo,
			...site,
		};

		normalized.profileUrl = `https://${normalized.domain}${normalized.profileUrl}`;

		return normalized as TorrentSiteInfo;
	}

	private normalizeTorrentSites(
		sites: TorrentSite[] | undefined,
		defaultSiteInfo: DefaultTorrentSiteInfo
	): TorrentSiteInfo[] | undefined {
		if (!sites) {
			return undefined;
		}

		return sites.map((site) => this.normalizeTorrentSite(site, defaultSiteInfo));
	}

	getTorrentSiteInfo(host: string, channelName: string) {
		if (!this.values.torrentSitesInfo) {
			return undefined;
		}

		for (const site of this.values.torrentSitesInfo) {
			if (site.host === host && (!site.channels || site.channels.includes(channelName))) {
				return site;
			}
		}

		return undefined;
	}

	merge(newConfig: ConfigType) {
		this._merge_config_objects(this.values, newConfig);
	}

	_merge_config_objects(oldConfig: ConfigType, newConfig: ConfigType) {
		// semi exposed function so that we can test it
		// it mutates the oldConfig, but returns it as a convenience for testing

		for (const key in newConfig) {
			if (!Object.prototype.hasOwnProperty.call(oldConfig, key)) {
				log.warn(`Unknown key "${colors.bold(key)}", please verify your config.`);
			}
		}

		return _.mergeWith(oldConfig, newConfig, (objValue, srcValue, key) => {
			// Do not override config variables if the type is incorrect (e.g. object changed into a string)
			if (
				typeof objValue !== "undefined" &&
				objValue !== null &&
				typeof objValue !== typeof srcValue
			) {
				log.warn(`Incorrect type for "${colors.bold(key)}", please verify your config.`);

				// eslint-disable-next-line @typescript-eslint/no-unsafe-return
				return objValue;
			}

			// For arrays, simply override the value with user provided one.
			if (_.isArray(objValue)) {
				// eslint-disable-next-line @typescript-eslint/no-unsafe-return
				return srcValue;
			}
		});
	}

	setHome(newPath: string) {
		this.#homePath = Helper.expandHome(newPath);

		// Reload config from new home location
		const configPath = this.getConfigPath();

		if (fs.existsSync(configPath)) {
			const userConfig = require(configPath);

			if (_.isEmpty(userConfig)) {
				log.warn(
					`The file located at ${colors.green(
						configPath
					)} does not appear to expose anything.`
				);
				log.warn(
					`Make sure it is non-empty and the configuration is exported using ${colors.bold(
						"module.exports = { ... }"
					)}.`
				);
				log.warn("Using default configuration...");
			}

			this.merge(userConfig);
		}

		// Hostnames are case-insensitive. Network.validate() lowercases the host of
		// every incoming/persisted network, so normalize the configured default to
		// the same canonical form once here at load. This keeps the lockNetwork
		// allow-list comparison in Network.validate() correct no matter what casing
		// an admin used for defaults.host in config.js (see #4733).
		if (this.values.defaults.host) {
			this.values.defaults.host = this.values.defaults.host.toLowerCase();
		}

		this.values.torrentSitesInfo = this.normalizeTorrentSites(
			this.values.torrentSites,
			this.values.defaultTorrentSiteInfo
		);

		if (this.values.fileUpload.baseUrl) {
			try {
				new URL("test/file.png", this.values.fileUpload.baseUrl);
			} catch (e: any) {
				this.values.fileUpload.baseUrl = undefined;

				log.warn(
					`The ${colors.bold("fileUpload.baseUrl")} you specified is invalid: ${String(
						e
					)}`
				);
			}
		}

		this.values.fileUpload.externalUploadOrigins =
			this.values.fileUpload.externalUploadOrigins.flatMap((value) => {
				try {
					const url = new URL(value);

					if (
						url.protocol !== "https:" ||
						url.username ||
						url.password ||
						url.pathname !== "/" ||
						url.search ||
						url.hash
					) {
						throw new Error("must be an HTTPS origin without credentials or a path");
					}

					return [url.origin];
				} catch (error: unknown) {
					log.warn(
						`Ignoring invalid fileUpload.externalUploadOrigins entry ${colors.bold(
							String(value)
						)}: ${error instanceof Error ? error.message : String(error)}`
					);
					return [];
				}
			});

		if (this.values.maskFileHost) {
			log.warn(
				`${colors.bold("maskFileHost")} is disabled: changing only a provider URL's host does not create the required reverse-proxy mapping.`
			);
			this.values.maskFileHost = false;
		}

		const manifestPath = Utils.getFileFromRelativeToRoot("public", "thelounge.webmanifest");
		const manifestExists = fs.existsSync(manifestPath);

		if (!manifestExists && process.env.NODE_ENV !== "test") {
			log.error(
				`The client application was not built. Run ${colors.bold(
					"NODE_ENV=production yarn build"
				)} to resolve this.`
			);
			process.exit(1);
		}

		if (manifestExists) {
			try {
				const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
				this.values.themeColor = manifest.theme_color;
			} catch (e: any) {
				log.error(`Failed to read webmanifest: ${String(e)}`);
			}
		}

		// log dir probably shouldn't be world accessible.
		// Create it with the desired permission bits if it doesn't exist yet.
		let logsStat: Stats | undefined = undefined;

		const userLogsPath = this.getUserLogsPath();

		try {
			logsStat = fs.statSync(userLogsPath);
		} catch {
			// ignored on purpose, node v14.17.0 will give us {throwIfNoEntry: false}
		}

		if (!logsStat) {
			try {
				fs.mkdirSync(userLogsPath, {recursive: true, mode: 0o750});
			} catch (e: any) {
				log.error("Unable to create logs directory", e);
			}
		} else if (logsStat && logsStat.mode & 0o001) {
			log.warn(
				userLogsPath,
				"is world readable.",
				"The log files may be exposed. Please fix the permissions."
			);

			if (os.platform() !== "win32") {
				log.warn(`run \`chmod o-x "${userLogsPath}"\` to correct it.`);
			}
		}
	}
}

export default new Config();
