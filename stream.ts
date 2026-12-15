// How an item plays on pivi. A file the TV's browser can decode as it is
// (MP4 with H.264 and AAC, say) plays directly: the host fetches the file
// itself. Anything else (MKV, HEVC, AC3/DTS audio, a quality cap below the
// source, burned-in subtitles) goes through the server's universal
// transcoder as HLS, which converts only what it must: the video is copied
// when it can be and only the audio converted.
import type { ResolvedStream, VideoCodec } from '@pivi/sdk/protocol';
import {
	identity,
	transcodeDecision,
	urlFor,
	PlexError,
	type Item,
	type Media,
	type Server,
	type Stream
} from './api';

// What the TV's browser plays from a single file.
const DIRECT_CONTAINERS = new Set(['mp4', 'm4v', 'mov', 'webm']);
const DIRECT_AUDIO = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
// Plex's codec names, as pivi's player names them.
const VIDEO_CODECS: Record<string, VideoCodec> = {
	h264: 'h264',
	avc1: 'h264',
	hevc: 'hevc',
	h265: 'hevc',
	vp9: 'vp9',
	av1: 'av1'
};
// What the transcoder's bitrate is capped at for each height, in kbps.
const BITRATES: [number, number][] = [
	[2160, 40_000],
	[1440, 20_000],
	[1080, 10_000],
	[720, 4_000],
	[480, 1_500],
	[360, 750]
];
const LADDER = BITRATES.map(([height]) => height);

export type StreamOptions = { maxHeight?: number; codecs?: VideoCodec[] };

// `tiers`: whether the player may offer qualities. Only when the source
// itself plays directly: the player switches between the tiers of an HLS
// stream inside its playlist, and the transcoder's playlist has one variant.
export type StreamPlan =
	| { kind: 'direct'; mediaIndex: number; media: Media; tiers: boolean }
	| {
			kind: 'hls';
			mediaIndex: number;
			media: Media;
			tiers: boolean;
			maxHeight?: number;
			burnSubtitle?: number;
	  };

function codecOf(media: Media): VideoCodec | undefined {
	return VIDEO_CODECS[(media.videoCodec ?? '').toLowerCase()];
}

/**
 * Which version of the item to play: the largest that fits under the cap, or
 * the smallest when none does.
 */
export function pickMedia(item: Item, maxHeight?: number): number {
	const indexed = item.media
		.map((media, index) => ({ media, index }))
		.filter(({ media }) => media.parts.length > 0);
	if (indexed.length === 0) return -1;
	const height = (media: Media) => media.height ?? 0;
	const fitting = indexed.filter(({ media }) => !maxHeight || height(media) <= maxHeight);
	const pool = fitting.length ? fitting : indexed;
	const pick = fitting.length
		? pool.reduce((best, entry) => (height(entry.media) > height(best.media) ? entry : best))
		: pool.reduce((best, entry) => (height(entry.media) < height(best.media) ? entry : best));
	return pick.index;
}

// A subtitle the viewer chose in Plex (or that Plex selects by their language
// settings) and that pivi can't show as a text track, so it is burned in.
function subtitleToBurn(media: Media): Stream | undefined {
	const selected = media.parts[0]?.streams.find(
		(stream) => stream.streamType === 3 && stream.selected
	);
	return selected && !isTextTrack(selected) ? selected : undefined;
}

// External WebVTT files are handed to the player as they are.
function isTextTrack(stream: Stream): boolean {
	return !!stream.key && (stream.codec === 'vtt' || stream.codec === 'webvtt' || stream.format === 'vtt');
}

export function canPlayDirectly(media: Media, options: StreamOptions): boolean {
	const part = media.parts[0];
	if (!part || media.parts.length !== 1) return false;
	const container = (part.container ?? media.container ?? '').toLowerCase();
	if (!DIRECT_CONTAINERS.has(container)) return false;
	const codec = codecOf(media);
	// H.264 plays everywhere. Other codecs only where the device says it decodes them.
	if (!codec || (codec !== 'h264' && !(options.codecs ?? []).includes(codec))) return false;
	const audio = (media.audioCodec ?? '').toLowerCase();
	if (audio && !DIRECT_AUDIO.has(audio)) return false;
	if (options.maxHeight && (media.height ?? 0) > options.maxHeight) return false;
	return true;
}

export function planStream(item: Item, options: StreamOptions = {}): StreamPlan {
	const mediaIndex = pickMedia(item, options.maxHeight);
	const media = item.media[mediaIndex];
	if (!media) throw new PlexError('Nothing playable in this item');
	const burn = subtitleToBurn(media);
	const tiers = !burn && canPlayDirectly(media, { ...options, maxHeight: undefined });
	if (!burn && canPlayDirectly(media, options)) return { kind: 'direct', mediaIndex, media, tiers };
	const cap =
		options.maxHeight && (media.height ?? Infinity) > options.maxHeight ? options.maxHeight : undefined;
	return { kind: 'hls', mediaIndex, media, tiers, maxHeight: cap, burnSubtitle: burn?.id };
}

/** The heights the player offers: the source's, and the usual steps below it. */
export function qualitiesFor(item: Item): number[] {
	const source = Math.max(0, ...item.media.map((media) => media.height ?? 0));
	if (!source) return [];
	const steps = LADDER.filter((height) => height < source && height >= 360);
	return [source, ...steps].sort((a, b) => b - a);
}

function bitrateFor(height: number): number {
	return BITRATES.find(([step]) => height >= step)?.[1] ?? BITRATES.at(-1)![1];
}

/** The transcoder's parameters for a plan, shared by the decision and the playlist. */
export function transcodeParams(
	item: Item,
	plan: Extract<StreamPlan, { kind: 'hls' }>,
	session: string
): Record<string, string | number> {
	const params: Record<string, string | number> = {
		path: `/library/metadata/${item.key}`,
		mediaIndex: plan.mediaIndex,
		partIndex: 0,
		protocol: 'hls',
		fastSeek: 1,
		directPlay: 0,
		directStream: 1,
		directStreamAudio: 1,
		copyts: 1,
		// pivi is on the same network as the viewer, wherever the server is.
		location: 'lan',
		session,
		'X-Plex-Session-Identifier': session
	};
	if (plan.maxHeight) {
		const width = Math.round((plan.maxHeight * 16) / 9 / 2) * 2;
		params.videoResolution = `${width}x${plan.maxHeight}`;
		params.maxVideoBitrate = bitrateFor(plan.maxHeight);
		params.videoQuality = 100;
	}
	if (plan.burnSubtitle !== undefined) {
		params.subtitles = 'burn';
		params.subtitleStreamID = plan.burnSubtitle;
	} else {
		params.subtitles = 'none';
	}
	return params;
}

/** How the player titles an item: an episode with its show and number. */
export function playerTitle(item: Item): string {
	if (item.type !== 'episode') return item.title;
	const number = episodeNumber(item);
	return [item.grandparentTitle, number, item.title].filter(Boolean).join(' · ');
}

/** "S1 · E2", or whatever part of it is known. */
export function episodeNumber(item: Item): string {
	const season = item.parentIndex !== undefined ? `S${item.parentIndex}` : '';
	const episode = item.index !== undefined ? `E${item.index}` : '';
	return [season, episode].filter(Boolean).join(' · ');
}

function subtitleTracks(server: Server, media: Media): ResolvedStream['subtitleTracks'] {
	const tracks = (media.parts[0]?.streams ?? []).filter(
		(stream) => stream.streamType === 3 && isTextTrack(stream)
	);
	if (tracks.length === 0) return undefined;
	return tracks.map((stream) => ({
		language: stream.languageTag || 'und',
		label: stream.displayTitle,
		kind: 'caption',
		url: urlFor(server, stream.key!, { 'X-Plex-Token': server.token }),
		format: 'vtt'
	}));
}

/**
 * The stream for an item, by plan. `session` names the transcode session, so
 * the caller can stop it when the next stream starts.
 */
export async function resolvePlan(
	server: Server,
	item: Item,
	plan: StreamPlan,
	session: string
): Promise<ResolvedStream> {
	const common = {
		title: playerTitle(item),
		duration: item.duration ?? 0,
		qualities: plan.tiers ? qualitiesFor(item) : undefined,
		subtitleTracks: subtitleTracks(server, plan.media)
	};
	if (plan.kind === 'direct') {
		const part = plan.media.parts[0];
		return {
			...common,
			videoUrl: urlFor(server, part.key, { 'X-Plex-Token': server.token }),
			videoContainer: (part.container ?? plan.media.container) === 'webm' ? 'webm' : 'mp4',
			vcodec: codecOf(plan.media) ?? 'h264',
			acodec: plan.media.audioCodec
		};
	}
	const params = transcodeParams(item, plan, session);
	const decision = await transcodeDecision(server, params);
	if (!decision.ok) throw new PlexError(`The server can't stream this: ${decision.text}`);
	// The host fetches the playlist without the app's headers, so who is
	// asking travels in the URL.
	return {
		...common,
		videoUrl: urlFor(server, '/video/:/transcode/universal/start.m3u8', {
			...params,
			...identity(server.token)
		}),
		videoContainer: 'hls',
		vcodec: 'h264'
	};
}
