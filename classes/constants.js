function envFlag(name, defaultValue) {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return defaultValue;
    return !["0", "false", "no", "off"].includes(String(raw).toLowerCase());
}

function readBatchSize(name, fallback) {
    const raw = process.env[name];
    if (raw == null || String(raw).trim() === "") return fallback;
    const n = Number(String(raw).trim());
    if (!Number.isInteger(n) || n < 1) return fallback;
    return n;
}

module.exports = {
    // Rate Limiting Configuration (per domain)
    RATE_LIMITING: {
        DEFAULT_MIN_INTERVAL: 0,
        DEFAULT_MAX_PER_MINUTE: 1000,
        DEFAULT_JITTER: [10, 50],  // ← Add default jitter range [min, max]
        
        'mass.mako.co.il': {
            minInterval: 50,
            maxPerMinute: 200,
            jitter: [10, 100]  // ← 10-100ms jitter for Mako entitlement
        },
        'mako.co.il': {
            minInterval: 50,
            maxPerMinute: 300,
            jitter: [10, 100]   // ← 10-100ms jitter for Mako
        },
        'kan.org.il': {
            minInterval: 2000,       // 2 seconds minimum between requests (very airy)
            maxPerMinute: 25,        // Max 25 requests per minute (extremely conservative)
            jitter: [1000, 4000]     // Random 1-4 second jitter to appear human
        },
        'mobapi.kan.org.il': {
            minInterval: 350,
            maxPerMinute: 60,
            jitter: [50, 200]
        },
        '13tv.co.il': {
            minInterval: 0,
            maxPerMinute: 1000,
            jitter: [0, 0]      // ← NO jitter for Reshet
        }
    },

    // Fetch Method Configuration
    FETCH_METHOD_CONFIG: {
        // Domains that should NEVER switch from axios to got-scraping
        // (got-scraping gets blocked harder on these)
        AXIOS_ONLY_DOMAINS: [
            'mass.mako.co.il',
            'mako.co.il'  // Mako works better with axios
        ],

        // Domains that benefit from switching to got-scraping on errors
        PREFERS_GOT_SCRAPING: [
            'kan.org.il',      // Lobby/series pages work fine with got-scraping
            'kankids.org.il'   // Kids site also works with got-scraping
        ],

        RETRY_DELAY: 15000,        // Default delay between retry attempts
        REQUEST_TIMEOUT: 30000,    // 30 second timeout for requests
        MAX_RETRIES: 5,            // Maximum retry attempts
        MAX_CONCURRENT_REQUESTS: 10
    },

    // Fallback timings for a Kan session that is not inside a scraper run.
    // Scraper runs take their numbers from config/pacing.json (see classes/pacing.js).
    // Requests are serial, paced, and reuse the same cookies. A browser is
    // launched only after a Cloudflare challenge, and only one of them.
    // KAN_BROWSER_CHANNEL, KAN_BROWSER_EXECUTABLE, KAN_BROWSER_HEADLESS,
    // KAN_BROWSER_USER_DATA_DIR, KAN_BROWSER_LAUNCH_RETRIES,
    // KAN_BROWSER_LAUNCH_RETRY_DELAY_MS, and KAN_CHALLENGE_TIMEOUT_MS configure it.
    KAN_SESSION: {
        MIN_INTERVAL_MS: 2000,
        JITTER_MS: [1000, 4000],
        BACKOFF_MS: [8000, 12000],
        CHALLENGE_WAIT_MS: 8000,
        // Real Playwright pages wait for the interstitial to disappear.
        // The shorter CHALLENGE_WAIT_MS is only the fallback when the page
        // cannot wait on its own.
        CHALLENGE_TIMEOUT_MS: 30000,
        // Kan pages sometimes take longer than 20s without being a Cloudflare
        // block. Three attempts, with a pause between them, live in kanSession.
        REQUEST_TIMEOUT_MS: 45000,
        TIMEOUT_ATTEMPTS: 3,
        TIMEOUT_BACKOFF_MS: [2000, 4000],
        VIDEO_KEEP_RATIO: 0.85,
        // An incremental run that still has this fraction of the previous
        // series count is a full catalog, so the video check applies to it.
        FULL_CATALOG_SERIES_RATIO: 0.7,
        // Publish comparisons use series count, video count, and the
        // uncompressed JSON. Compressed ZIP size is not one of them: empty
        // descriptions shrink a ZIP even when the catalog grew.
        SERIES_KEEP_RATIO: 0.9,
        JSON_KEEP_RATIO: 0.7,
        DESCRIPTION_KEEP_RATIO: 0.5
    },

    // Scraper-Specific Configuration for Parallel Fetching
    //
    // IMPORTANT: These settings are tuned to avoid 403/rate limiting errors
    // - parallelFetching: true=parallel batches, false=sequential processing
    // - batchSize: Number of items to process in parallel (when parallelFetching=true)
    // - delayBetweenBatches: Delay in ms between batches (exponential backoff on errors)
    // - requestsPerSecond: Rate limiter setting (1-3 recommended for most sites)
    // - circuitBreakerThreshold: Consecutive failures before pausing (default: 5)
    // - circuitBreakerTimeout: Time in ms to pause after threshold (default: 60000 = 1min)
    //
    SCRAPER_CONFIG: {
        // Default behavior for all scrapers (conservative to avoid 403s)
        DEFAULT_PARALLEL_FETCHING: true,
        DEFAULT_BATCH_SIZE: 25,
        DEFAULT_DELAY_BETWEEN_BATCHES: 500, // 0.5 second delay between batches

        // Per-scraper overrides
        'KanArchiveScraper': {
            parallelFetching: false,       // Sequential - Kan Archive is sensitive
            batchSize: 5,                  // Conservative batch size
            delayBetweenBatches: 1000,     // 1s delay between requests
            requestsPerSecond: 1,          // Very conservative - old site infrastructure
            circuitBreakerThreshold: 3,    // Quick pause on failures
            circuitBreakerTimeout: 120000  // 2 minute pause after failures
        },

        'KanPodcastsScraper': {
            parallelFetching: false,       // Sequential - Cloudflare protected
            batchSize: 1,                  // Process one series at a time (extremely airy)
            delayBetweenBatches: 5000,     // 5s delay between series
            requestsPerSecond: 0.3,        // 1 request every 3+ seconds
            circuitBreakerThreshold: 2,    // Very quick pause on failures
            circuitBreakerTimeout: 300000  // 5 minute pause after failures
        },

        'KanKidsPodcastsScraper': {
            parallelFetching: false,
            batchSize: 1,
            delayBetweenBatches: 800,
            requestsPerSecond: 1,
            circuitBreakerThreshold: 3,
            circuitBreakerTimeout: 120000
        },

        'Kan88Scraper': {
            parallelFetching: false,       // Sequential - Cloudflare protected
            batchSize: 5,                  // Small batch size
            delayBetweenBatches: 1000,     // 1s delay between requests
            requestsPerSecond: 1,          // Very conservative
            circuitBreakerThreshold: 3
        },

        'KanDigitalScraper': {
            parallelFetching: false,       // Sequential - recent issues with bans
            batchSize: 5,                  // Small batch size
            delayBetweenBatches: 1000,     // 1s delay between requests
            requestsPerSecond: 2,
            circuitBreakerThreshold: 5
        },

        'KanKidsScraper': {
            parallelFetching: true,        // Small parallel batches of episode pages
            get batchSize() { return readBatchSize("KAN_KIDS_BATCH_SIZE", 4); },
            delayBetweenBatches: 500,      // Pause between batches
            requestsPerSecond: 2,
            circuitBreakerThreshold: 5
        },

        'KanTeensScraper': {
            parallelFetching: true,        // Small parallel batches of episode pages
            get batchSize() { return readBatchSize("KAN_TEENS_BATCH_SIZE", 4); },
            delayBetweenBatches: 500,      // Pause between batches
            requestsPerSecond: 2,
            circuitBreakerThreshold: 5
        },

        'ReshetScraper': {
            parallelFetching: true,        // Can handle parallel requests
            batchSize: 15,                 // Larger batch size
            delayBetweenBatches: 1000,     // 1s delay between requests
            requestsPerSecond: 3,          // Higher rate limit tolerance
            circuitBreakerThreshold: 5
        },

        'Sport5Scraper': {
            parallelFetching: true,        // Nested GetAllCategories fetches, bounded
            batchSize: 2,
            delayBetweenBatches: 250,
            requestsPerSecond: 2,
            circuitBreakerThreshold: 8
        },

        'Ch14Scraper': {
            parallelFetching: true,
            batchSize: 4,
            delayBetweenBatches: 80,
            requestsPerSecond: 4,
            circuitBreakerThreshold: 8
        },

        'I24NewsScraper': {
            parallelFetching: true,
            batchSize: 4,
            delayBetweenBatches: 80,
            requestsPerSecond: 4,
            circuitBreakerThreshold: 8
        },

        'Ch9Scraper': {
            parallelFetching: true,
            batchSize: 2,
            delayBetweenBatches: 280,
            requestsPerSecond: 2,
            circuitBreakerThreshold: 8
        },

        'Sport1Scraper': {
            parallelFetching: true,
            batchSize: 2,
            delayBetweenBatches: 300,
            requestsPerSecond: 2,
            circuitBreakerThreshold: 8
        }

        // Other scrapers will use defaults (sequential) unless specified here
    },
    
    LOG4JS: {
        LEVEL: "debug",
        MAX_SIZE: 10 * 1024 * 1024,  // 10MB max log file size
        BACKUP_FILES: 3,              // Keep 3 backup files
        FILENAME: "logs/Stremio-Repos.log",
        TYPE: "file"
    },

    // "local", "github", or "both". SAVE_MODE=local writes output/ and does not upload.
    SAVE_MODE: process.env.SAVE_MODE || "github",
    SAVE_FOLDER: "output",
    PREFIX: "il_",

    // Database Update Configuration.
    // Set WRITE_TO_GITHUB=false or UPDATE_DATABASE=false for a local dry run.
    // An empty result is never published (see BaseScraper), because
    // updateFromJSON deletes that scraper's Supabase rows before inserting.
    WRITE_TO_GITHUB: envFlag("WRITE_TO_GITHUB", true),
    UPDATE_DATABASE: envFlag("UPDATE_DATABASE", true),

    // Incremental Scraping Configuration
    INCREMENTAL_SCRAPING: {
        enabled: true,         // Master switch - ENABLED to reduce 403s
        forceRefreshDays: 7,   // Re-scrape series older than X days

        // Per-scraper configuration
        // Only enabled scrapers will use incremental mode by default
        // All scrapers support incremental mode via URL parameter: &mode=incremental
        'KanDigitalScraper': {
            enabled: true,           // ENABLED - needs it due to HTTP 403 blocking
            forceRefreshDays: 3      // Refresh more frequently
        },
        'KanPodcastsScraper': {
            enabled: true,           // ENABLED - needs it due to size (266 series, thousands of episodes)
            forceRefreshDays: 3      // Refresh more frequently
        },
        'Kan88Scraper': {
            enabled: true,           // ENABLED - Cloudflare protection, benefits from reduced requests
            forceRefreshDays: 3      // Refresh more frequently
        }
        // All other scrapers default to enabled: false
        // Can be overridden via URL parameter: &mode=incremental or &mode=full
    },
    HEADERS: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:143.0) Gecko/20100101 Firefox/143.0',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br, zstd',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Priority': 'u=0, i'
    },
    
    // Published catalogs are committed under output/ on main. GitHub Pages
    // (*.github.io) does not serve that folder and returns HTTP 404.
    URL_JSON_BASE: "https://raw.githubusercontent.com/tomartsh/Stremio-KanBoxRepos/main/output/", 
    URLS_ASSETS_BASE: "https://raw.githubusercontent.com/tomartsh/Stremio-KanBoxAddon/main/assets/",

    //Kan constants
    KAN_URL_ADDRESS: "https://www.kan.org.il/lobby/kan11",
    KAN_DIGITAL_IMAGE_PREFIX: "https://www.kan.org.il",
    KAN_BASE_URL: "https://www.kan.org.il",

    // Kan-Box constants
    KAN_BOX_URL: 'https://www.kan.org.il/lobby/kan-box/',
    KAN_BOX_IGNORE_LIST: [
        'הליגה הלאומית',
        'דוקו מהארכיון',
        'בידור ואירוח מהארכיון',
        'ילדים ונוער מהארכיון',
        'תרבות ופנאי מהארכיון',
        'קומדיה וסאטירה מהארכיון',
        'אוצרות הארכיון',
        'ילדים ונוער'
    ],
    
    KAN_ARCHIVE: {
        IMAGE_PREFIX: "https://www.kan.org.il",
        URL_ADDRESS: "https://www.kan.org.il/lobby/series/",
    },

    HINUKHIT: {
        URL_TINY: "https://www.kankids.org.il/lobby-kids/tiny/",
        URL_TEENS: "https://www.kankids.org.il/lobby-kids/kids-teens",
        URL_KIDS_CONTENT_PREFIX: "https://www.kankids.org.il",
        // Sitemap section for each redesigned lobby. The pages themselves
        // only render about 20 cards and do not page.
        SECTION_KIDS: "ktantanim-main",
        SECTION_TEENS: "hinuchit-main",
        SUBPREFIX_KIDS: "kids",
        SUBPREFIX_TEENS: "teens",
        // Kan-Box category for teens (single category to scrape)
        KAN_BOX_CATEGORY: 'ילדים ונוער'
    },

    KAN88_POCASTS_URL: "https://www.kan.org.il/content/kan/podcasts/kan88/",

    PODCASTS: {
        BASE_MOB_API: 'https://mobapi.kan.org.il/api/mobile/subClass',
        URL: "https://www.kan.org.il/lobby/podcasts-lobby/",
        KAN_CATEGORIES: "4451", 
        // Kids podcasts: the lobby lists the first 8 shows, the load-more endpoint the rest.
        // The old mobile category (4562) no longer returns anything.
        KIDS_BASE_URL: "https://www.kankids.org.il",
        KIDS_LOBBY_URL: "https://www.kankids.org.il/lobby-kids/podcasts-kids/",
        KIDS_GET_RECOMMENDED_URL: "https://www.kankids.org.il/umbraco/surface/RecommendedPodcast/GetRecommended",
        KIDS_GET_RECOMMENDED_ALL_ITEMS: 10000,
        KIDS_LOBBY_NODE_ID: "419086",
        KIDS_ITEMS_PER_PAGE: 8,
        KIDS_MAX_RECOMMENDED_PAGES: 20,
        KIDS_DATE_LOOKUP_LIMIT: 30,
        SUBPREFIX_KIDS: "kidspodcasts",
        SUBPREFIX: "podcasts",
        USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'
    },

    //Mako constants (Keshet channel 12)
    MAKO: { 
        URL_VOD: "https://www.mako.co.il/mako-vod-index?platform=responsive",
        URL_BASE: "http://www.mako.co.il",
        URL_SUFFIX: "?platform=responsive",
        URL_SUFFIX_ALT: "?type=service",
        URL_EPISODE: (vcmid, channelId) => `https://www.mako.co.il/AjaxPage?jspName=playlist.jsp&vcmid=${vcmid}&videoChannelId=${channelId}&galleryChannelId=${vcmid}&isGallery=false&consumer=web_html5&encryption=no`,
        URL_ENTITLEMENT_SERVICES: "https://mass.mako.co.il/ClicksStatistics/entitlementsServicesV2.jsp",
    },

    //Channel 13 (Reshet) constants
    RESHET: {
        URL_VOD: "https://13tv.co.il/all-shows/all-shows-list/",
        URL_HOME: "https://13tv.co.il/allshows/",
        URL_BASE: "https://13tv.co.il",
        HEADERS: {
            "accept": "*/*",
            "accept-language": "en",
            "content-type": "application/json",
            "sec-fetch-dest": "empty",
            "sec-fetch-mode": "cors",
            "sec-fetch-site": "cross-site",
            "referrer": "https://13tv.co.il",
            "referrerPolicy": "strict-origin-when-cross-origin",
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0"
        },
        PARTNER_ID: "2748741",
        URL_STREAM: "https://cdnapisec.kaltura.com/api_v3/service/multirequest"
    },

    
    //Sport5
    URL_SPORT5_VOD: "https://vod.sport5.co.il/HTML/External/VodCentertDS.txt",
    SPORT5: {
        URL_VOD: "https://vod.sport5.co.il/HTML/External/VodCentertDS.txt",
        // vod.sport5.co.il is geo-restricted. The same file is also served here.
        URL_VOD_FALLBACK: "https://www.sport5.co.il/HTML/External/VodCentertDS.txt",
        URL_BASE: "https://vod.sport5.co.il",
        // Nested seasons/rounds. Geo-restricted like the VOD host; www returns 404.
        URL_GET_CATEGORIES: "https://vod.sport5.co.il/ajax/GetAllCategories.aspx/GettMessage",
        URL_RADIO: "https://radio.sport5.co.il/data/data.json",
        // Nested GetAllCategories is behind F5 BIG-IP ASM. Concurrency 2 and a
        // 250ms gap stayed at HTTP 200 for a 100-request probe; 5 / 80ms hit 403.
        SUBCATEGORY_CONCURRENCY: 2,
        SUBCATEGORY_DELAY_MS: 250,
        SUBCATEGORY_TIMEOUT_MS: 15000,
        SUBCATEGORY_RETRIES: 3,
        SUBCATEGORY_GEO_BLOCK_CONSECUTIVE_403: 3,
        SUBCATEGORY_WAF_ABORT_CONSECUTIVE_403: 5,
        SUBCATEGORY_WAF_BACKOFF_MS: [15000, 30000, 60000]
    },

    // Channel 14 (עכשיו 14) Univtec Insight API. x-tenant-id selects the tenant.
    // CMS findOnlyPublish is shared across tenants, so series lists are filtered
    // by ACCOUNT_ID. pages/* already scopes to channel14.
    CH14: {
        API_BASE: "https://insight-api-shared.univtec.com",
        TENANT_ID: "channel14",
        ACCOUNT_ID: "6397753fff871971ae6a3c03",
        PROGRAMS_PAGE_ID: "66d85aaa6e9a9c00237dec06",
        ORIGIN: "https://vod.c14.co.il",
        REFERER: "https://vod.c14.co.il/",
        USER_AGENT: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        SERIES_CONCURRENCY: 4,
        REQUEST_DELAY_MS: 80,
        CMS_PAGE_SIZE: 100,
        TIMEOUT_MS: 30000,
        RETRIES: 3,
        RETRY_DELAY_MS: 400
    },

    // i24NEWS VOD. Univtec tenant i24israel serves Hebrew, English (region
    // "all"), French, and Arabic. Wiztivi is the older fallback catalog.
    I24NEWS: {
        API_BASE: "https://insight-api-shared.univtec.com",
        TENANT_ID: "i24israel",
        ORIGIN: "https://video.i24news.tv",
        REFERER: "https://video.i24news.tv/",
        USER_AGENT: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        WIZTIVI_BASE: "https://api.i24news.wiztivi.io",
        SERIES_CONCURRENCY: 4,
        REQUEST_DELAY_MS: 80,
        SECTION_PAGE_SIZE: 100,
        CMS_PAGE_SIZE: 100,
        WIZTIVI_PAGE_SIZE: 50,
        TIMEOUT_MS: 30000,
        RETRIES: 3,
        RETRY_DELAY_MS: 400
    },

    // Channel 9 (9 канал) Univtec Insight API. x-tenant-id selects the tenant.
    // CMS findOnlyPublish is shared across tenants, so series lists are filtered
    // by ACCOUNT_ID. pages/* already scopes to channel9. Keep concurrency and
    // request delay low so the Univtec host and the scraper box are not taxed.
    CH9: {
        API_BASE: "https://insight-api-shared.univtec.com",
        TENANT_ID: "channel9",
        ACCOUNT_ID: "686d1a07d9a706e5318b5d6b",
        HOME_PAGE_ID: "686d1a07d9a706e5318b5e45",
        PROGRAMS_SECTION_ID: "68850f7745dda4180ff2f84c",
        ORIGIN: "https://stream.9tv.co.il",
        REFERER: "https://stream.9tv.co.il/",
        USER_AGENT: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        SERIES_CONCURRENCY: 2,
        REQUEST_DELAY_MS: 280,
        SECTION_PAGE_SIZE: 100,
        CMS_PAGE_SIZE: 100,
        TIMEOUT_MS: 30000,
        RETRIES: 3,
        RETRY_DELAY_MS: 500
    },

    // Sport 1 VOD (sport1.maariv.co.il). League lists come from the
    // WordPress JSON API. Playable streams are resolved on Walla.
    // Keep concurrency and request delay low so Sport 1, Walla, and the
    // scraper box are not taxed.
    SPORT1: {
        SITE_BASE: "https://sport1.maariv.co.il",
        WALLA_BASE: "https://dal.walla.co.il",
        ORIGIN: "https://sport1.maariv.co.il",
        REFERER: "https://sport1.maariv.co.il/vod/",
        USER_AGENT: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        SERIES_CONCURRENCY: 2,
        REQUEST_DELAY_MS: 300,
        ROWS_PER_REQUEST: 800,
        MAX_VIDEOS_PER_LEAGUE: 800,
        MAX_PAGES_PER_LEAGUE: 120,
        TIMEOUT_MS: 30000,
        RETRIES: 3,
        RETRY_DELAY_MS: 500
    },

    //Knesset
    KNESSET_URL_TV: "https://www.knesset.tv",

    //TMDB (The Movie Database) API
    TMDB: {
        API_KEY: process.env.TMDB_API_KEY || "",
        BASE_URL: "https://api.themoviedb.org/3",
        ENABLED: !!(process.env.TMDB_API_KEY && process.env.TMDB_API_KEY !== "your_tmdb_api_key_here"),
        SEARCH_ENDPOINT: "/search/tv",
        SERIES_ENDPOINT: "/tv",
        TIMEOUT: 10000, // 10 second timeout for TMDB requests
        LANGUAGE: "he" // Default to Hebrew for Israeli content
    }
};