/**
 * Turn Kan mobile program feeds into catalog rows, with HTML fallbacks
 * left to each scraper when the feed is missing or thinner than the
 * published catalog.
 */

const {
    getProgram,
    programIdFromUrl,
    preservePublishedVideoIds,
    coverageKeepsPrevious,
    seasonFromEpisodeUrl
} = require("./kanMobileApi.js");
const { numberDigitalEpisodes } = require("./kanDigitalParse.js");

function previousVideosOf(scraper, seriesId) {
    if (scraper && typeof scraper.previousVideosFor === "function") {
        return scraper.previousVideosFor(seriesId) || [];
    }
    const row = scraper && scraper._jsonObj && scraper._jsonObj[seriesId];
    return (row && row.meta && row.meta.videos) || [];
}

async function loadProgramOrNull(programId, logger) {
    if (!programId) return null;
    try {
        const program = await getProgram(programId);
        if (!program || !Array.isArray(program.episodes) || program.episodes.length === 0) return null;
        return program;
    } catch (error) {
        if (logger) logger.warn(`kanMobileCatalog => program ${programId} failed: ${error.message}`);
        return null;
    }
}

function digitalVideosFromProgram(program, seriesId, previousVideos) {
    const episodes = (program.episodes || []).map((episode) => ({
        url: episode.url,
        title: episode.title,
        image: episode.image,
        description: episode.description,
        season: seasonFromEpisodeUrl(episode.url),
        episodeNo: episode.episodeNo
    }));
    const numbered = numberDigitalEpisodes(episodes);
    const videos = numbered.map((episode) => ({
        id: `${seriesId}:${episode.season}:${episode.episodeNo}`,
        name: episode.title,
        season: episode.season,
        episode: episode.episodeNo,
        description: episode.description || "",
        thumbnail: episode.image || "",
        released: "",
        episodeLink: episode.url,
        streams: []
    }));
    const withDates = videos.map((video, index) => {
        const source = program.episodes.find((episode) => episode.url === video.episodeLink) || program.episodes[index];
        if (source && source.released && !video.released) video.released = source.released;
        return video;
    });
    return preservePublishedVideoIds(withDates, previousVideos, seriesId);
}

function podcastVideosFromProgram(program, seriesId, previousVideos) {
    const episodes = (program.episodes || []).slice().sort((a, b) => {
        const dateA = a.released ? new Date(a.released).getTime() : 0;
        const dateB = b.released ? new Date(b.released).getTime() : 0;
        return dateB - dateA;
    });
    const videos = episodes.map((episode, index) => {
        const episodeNo = episodes.length - index;
        let uniqueTitle = episode.title;
        if (!/^פרק \d+/.test(uniqueTitle)) uniqueTitle = `פרק ${episodeNo}: ${uniqueTitle}`;
        const streams = episode.stream && episode.stream.url && episode.stream.kind !== "youtube"
            ? [{ url: episode.stream.url, name: uniqueTitle }]
            : [];
        return {
            id: `${seriesId}:1:${episodeNo}`,
            title: uniqueTitle,
            name: uniqueTitle,
            season: 1,
            episode: episodeNo,
            description: episode.description || "",
            thumbnail: episode.image || "",
            released: episode.released || "",
            episodeLink: episode.url,
            streams
        };
    });
    return preservePublishedVideoIds(videos, previousVideos, seriesId);
}

function educationalEpisodesFromProgram(program) {
    const grouped = new Map();
    for (const episode of program.episodes || []) {
        const season = seasonFromEpisodeUrl(episode.url);
        if (!grouped.has(season)) grouped.set(season, []);
        grouped.get(season).push(episode);
    }
    const numbered = [];
    for (const [season, list] of grouped) {
        list.forEach((episode, index) => {
            numbered.push({
                url: episode.url,
                title: episode.title,
                image: episode.image,
                description: episode.description,
                season,
                episodeNo: episode.episodeNo || (index + 1),
                datePublished: episode.released || "",
                stream: episode.stream && episode.stream.kind !== "youtube" && episode.stream.url
                    ? { url: episode.stream.url, type: "series", name: episode.title, description: episode.description || "" }
                    : undefined
            });
        });
    }
    return numbered;
}

async function programForSeries(seriesUrl, programId, previousVideos, logger) {
    const id = programId || programIdFromUrl(seriesUrl);
    const program = await loadProgramOrNull(id, logger);
    if (!program) return null;
    if (!coverageKeepsPrevious(program.episodes, previousVideos)) {
        if (logger) logger.info(`kanMobileCatalog => program ${id} is missing published episodes, falling back`);
        return null;
    }
    return program;
}

module.exports = {
    previousVideosOf,
    loadProgramOrNull,
    digitalVideosFromProgram,
    podcastVideosFromProgram,
    educationalEpisodesFromProgram,
    programForSeries
};
