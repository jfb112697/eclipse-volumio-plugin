'use strict';

/**
 * Client for Eclipse Music addons.
 *
 * Speaks the documented addon API (https://eclipsemusic.app/docs):
 *   GET /manifest.json
 *   GET /search?q={query}
 *   GET /stream/{id}
 *   GET /album/{id}   (optional)
 *   GET /artist/{id}  (optional)
 *   GET /playlist/{id} (optional)
 *
 * Some addons in the wild (e.g. api.eclipsemusic.app) mount the detail
 * endpoints as query parameters instead of path segments
 * (/stream?trackId=.., /album?id=..). For every detail call the path style
 * is tried first and the query style is used as a fallback on HTTP 404.
 * The style that works is remembered, so the fallback costs at most one
 * extra request per addon.
 */

const http = require('http');
const https = require('https');

const REQUEST_TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 20 * 1024 * 1024;

function httpGetJson(url, redirectsLeft) {
  const redirects = redirectsLeft === undefined ? MAX_REDIRECTS : redirectsLeft;

  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new Error('Invalid addon URL: ' + url));
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const request = transport.get(parsed, {
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'volumio-eclipse-broker/1.0'
      }
    }, (response) => {
      const status = response.statusCode || 0;

      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume();
        if (redirects <= 0) {
          reject(new Error('Too many redirects fetching ' + url));
          return;
        }
        let next;
        try {
          next = new URL(response.headers.location, url).toString();
        } catch (err) {
          reject(new Error('Invalid redirect from ' + url));
          return;
        }
        resolve(httpGetJson(next, redirects - 1));
        return;
      }

      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES) {
          request.destroy(new Error('Response too large from ' + url));
        }
      });
      response.on('end', () => {
        if (status < 200 || status >= 300) {
          const err = new Error('HTTP ' + status + ' fetching ' + url);
          err.statusCode = status;
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(new Error('Invalid JSON from ' + url));
        }
      });
      response.on('error', reject);
    });

    request.on('timeout', () => request.destroy(new Error('Request timed out: ' + url)));
    request.on('error', reject);
  });
}

function asUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

function asString(value) {
  return value === undefined || value === null ? null : String(value);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function pickArtistName(source) {
  if (!source) return { name: null, id: null };
  if (typeof source.artist === 'string') return { name: source.artist, id: null };
  if (source.artist && typeof source.artist === 'object') {
    return { name: asString(source.artist.name), id: asString(source.artist.id) };
  }
  if (Array.isArray(source.artists) && source.artists.length) {
    const name = source.artists
      .map((a) => (a && a.name) || '')
      .filter(Boolean)
      .join(', ');
    return {
      name: name || null,
      id: asString(source.artists[0] && source.artists[0].id)
    };
  }
  return { name: null, id: null };
}

function normalizeTrack(raw) {
  if (!raw || raw.id === undefined || raw.id === null) return null;

  const artist = pickArtistName(raw);

  let album = null;
  let albumId = null;
  let albumArt = null;
  if (typeof raw.album === 'string') {
    album = raw.album;
  } else if (raw.album && typeof raw.album === 'object') {
    album = asString(raw.album.title) || asString(raw.album.name);
    albumId = asString(raw.album.id);
    albumArt = asUrl(raw.album.coverURL) || asUrl(raw.album.artworkURL);
  }

  return {
    id: asString(raw.id),
    title: asString(raw.title) || asString(raw.name) || '',
    artist: artist.name,
    artistId: artist.id,
    album,
    albumId,
    artworkUrl: asUrl(raw.artworkURL) || asUrl(raw.coverURL) || asUrl(raw.imageURL) || albumArt,
    duration: typeof raw.duration === 'number' ? Math.round(raw.duration) : null,
    trackNumber: raw.trackNumber || raw.tracknumber || null,
    isrc: raw.isrc || null,
    streamUrl: asUrl(raw.streamURL) || asUrl(raw.streamUrl)
  };
}

function normalizeAlbum(raw) {
  if (!raw || raw.id === undefined || raw.id === null) return null;

  const artist = pickArtistName(raw);
  let year = asString(raw.year);
  if (!year && typeof raw.releaseDate === 'string') {
    year = raw.releaseDate.slice(0, 4) || null;
  }

  return {
    id: asString(raw.id),
    title: asString(raw.title) || asString(raw.name) || '',
    artist: artist.name,
    artistId: artist.id,
    artworkUrl: asUrl(raw.artworkURL) || asUrl(raw.coverURL) || asUrl(raw.imageURL),
    year,
    trackCount: raw.trackCount || raw.numberOfTracks || null
  };
}

function normalizeArtist(raw) {
  if (!raw || raw.id === undefined || raw.id === null) return null;

  return {
    id: asString(raw.id),
    name: asString(raw.name) || asString(raw.title) || '',
    artworkUrl: asUrl(raw.artworkURL) || asUrl(raw.imageURL) || asUrl(raw.picture)
  };
}

function normalizePlaylist(raw) {
  if (!raw || raw.id === undefined || raw.id === null) return null;

  return {
    id: asString(raw.id),
    title: asString(raw.title) || asString(raw.name) || '',
    creator: asString(raw.creator),
    artworkUrl: asUrl(raw.artworkURL) || asUrl(raw.coverURL) || asUrl(raw.imageURL),
    trackCount: raw.trackCount || raw.numberOfTracks || null
  };
}

function normalizeBaseUrl(baseUrl) {
  let url = String(baseUrl || '').trim();
  url = url.replace(/\/+$/, '');
  url = url.replace(/\/manifest\.json$/i, '');
  return url;
}

class AddonClient {
  constructor(baseUrl) {
    this.baseUrl = normalizeBaseUrl(baseUrl);
    if (!/^https?:\/\//i.test(this.baseUrl)) {
      throw new Error('Addon URL must start with http:// or https://');
    }
    // endpoint kind ('stream' | 'album' | ...) -> 'path' | 'query'
    this.endpointStyles = {};
  }

  getManifest() {
    return httpGetJson(this.baseUrl + '/manifest.json');
  }

  async search(query) {
    const data = await httpGetJson(this.baseUrl + '/search?q=' + encodeURIComponent(query));
    return {
      tracks: asArray(data.tracks).map(normalizeTrack).filter(Boolean),
      albums: asArray(data.albums).map(normalizeAlbum).filter(Boolean),
      artists: asArray(data.artists).map(normalizeArtist).filter(Boolean),
      playlists: asArray(data.playlists).map(normalizePlaylist).filter(Boolean)
    };
  }

  async getAlbum(id) {
    const data = await this.fetchDetail('album', id);
    const rawAlbum = data.album && typeof data.album === 'object' ? data.album : data;
    return {
      album: normalizeAlbum(rawAlbum) || { id: asString(id), title: '' },
      tracks: asArray(data.tracks).map(normalizeTrack).filter(Boolean)
    };
  }

  async getArtist(id) {
    const data = await this.fetchDetail('artist', id);
    const rawArtist = data.artist && typeof data.artist === 'object' ? data.artist : data;
    return {
      artist: normalizeArtist(rawArtist) || { id: asString(id), name: '' },
      topTracks: asArray(data.topTracks || data.tracks).map(normalizeTrack).filter(Boolean),
      albums: asArray(data.albums).map(normalizeAlbum).filter(Boolean)
    };
  }

  async getPlaylist(id) {
    const data = await this.fetchDetail('playlist', id);
    const rawPlaylist = data.playlist && typeof data.playlist === 'object' ? data.playlist : data;
    return {
      playlist: normalizePlaylist(rawPlaylist) || { id: asString(id), title: '' },
      tracks: asArray(data.tracks).map(normalizeTrack).filter(Boolean)
    };
  }

  /**
   * Resolves a playable stream URL for a track id.
   * Returns the addon's raw payload ({ url, format, quality, ... }).
   */
  async getStream(id, quality) {
    const encId = encodeURIComponent(id);
    const encQuality = quality ? encodeURIComponent(quality) : null;
    const pathSuffix = encQuality ? '?quality=' + encQuality : '';
    const querySuffix = encQuality ? '&quality=' + encQuality : '';

    const candidates = [
      { style: 'path', url: this.baseUrl + '/stream/' + encId + pathSuffix },
      { style: 'query', url: this.baseUrl + '/stream?trackId=' + encId + querySuffix },
      { style: 'query', url: this.baseUrl + '/stream?id=' + encId + querySuffix }
    ];

    const data = await this.tryCandidates('stream', candidates);
    if (!data || !asUrl(data.url)) {
      throw new Error('Addon returned no stream URL for track ' + id);
    }
    return data;
  }

  fetchDetail(kind, id) {
    const encId = encodeURIComponent(id);
    return this.tryCandidates(kind, [
      { style: 'path', url: this.baseUrl + '/' + kind + '/' + encId },
      { style: 'query', url: this.baseUrl + '/' + kind + '?id=' + encId }
    ]);
  }

  /**
   * Tries endpoint URL styles in order (remembering the one that worked).
   * Only an HTTP 404 moves on to the next style — any other error means we
   * reached a real endpoint that failed, so it is thrown immediately.
   */
  async tryCandidates(kind, candidates) {
    const preferred = this.endpointStyles[kind];
    const ordered = preferred
      ? candidates.filter((c) => c.style === preferred).concat(candidates.filter((c) => c.style !== preferred))
      : candidates;

    let lastNotFound = null;
    for (const candidate of ordered) {
      try {
        const data = await httpGetJson(candidate.url);
        this.endpointStyles[kind] = candidate.style;
        return data;
      } catch (err) {
        if (err.statusCode === 404) {
          lastNotFound = err;
          continue;
        }
        throw err;
      }
    }
    throw lastNotFound || new Error('No ' + kind + ' endpoint available on this addon');
  }
}

module.exports = AddonClient;
