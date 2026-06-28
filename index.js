const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const util = require('util');

const execPromise = util.promisify(exec);

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Ensure downloads directory exists
const DOWNLOADS_DIR = path.join(__dirname, 'downloads');
if (!fs.existsSync(DOWNLOADS_DIR)) {
  fs.mkdirSync(DOWNLOADS_DIR, { recursive: true });
}

// Clean up old files periodically (every 10 minutes)
setInterval(() => {
  try {
    const files = fs.readdirSync(DOWNLOADS_DIR);
    const now = Date.now();
    files.forEach(file => {
      const filePath = path.join(DOWNLOADS_DIR, file);
      try {
        const stats = fs.statSync(filePath);
        if (now - stats.mtimeMs > 10 * 60 * 1000) {
          fs.unlinkSync(filePath);
          console.log(`Cleaned up: ${file}`);
        }
      } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
}, 10 * 60 * 1000);

// Get yt-dlp binary path
function getYtDlpPath() {
  try {
    const ytDlp = require('youtube-dl-exec');
    return ytDlp.constants.YOUTUBE_DL_PATH;
  } catch (e) {
    const paths = [
      path.join(__dirname, 'node_modules', 'youtube-dl-exec', 'bin', 'yt-dlp.exe'),
      path.join(__dirname, 'node_modules', 'youtube-dl-exec', 'bin', 'yt-dlp'),
    ];
    for (const p of paths) {
      if (fs.existsSync(p)) return p;
    }
    return 'yt-dlp';
  }
}

const YT_DLP = getYtDlpPath();
console.log('yt-dlp binary:', YT_DLP, '| Exists:', fs.existsSync(YT_DLP));

// Extract just the video URL (remove playlist params)
function extractVideoUrl(url) {
  const match = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  if (match) {
    const videoId = match[1];
    return `https://www.youtube.com/watch?v=${videoId}`;
  }
  return url;
}

// Get video info using yt-dlp
async function getVideoInfo(url) {
  const cleanUrl = extractVideoUrl(url);
  
  const command = `"${YT_DLP}" --no-warnings --no-playlist --dump-json "${cleanUrl}"`;
  
  const { stdout } = await execPromise(command, { 
    timeout: 30000, 
    maxBuffer: 10 * 1024 * 1024
  });
  
  const jsonLine = stdout.trim().split('\n')[0];
  if (!jsonLine) {
    throw new Error('No output from yt-dlp');
  }
  const data = JSON.parse(jsonLine);
  
  return {
    title: data.title || 'Unknown',
    duration: data.duration || 0,
    thumbnail: data.thumbnail || '',
    author: data.uploader || data.channel || 'Unknown',
    videoId: data.id || '',
    durationString: data.duration_string || '0:00'
  };
}

// API endpoint to get video info
app.post('/api/info', async (req, res) => {
  try {
    const { url } = req.body;
    
    if (!url) {
      return res.status(400).json({ error: 'Please provide a YouTube URL' });
    }

    const ytRegex = /(?:youtube\.com\/(?:watch\?v=|embed\/|v\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
    if (!ytRegex.test(url)) {
      return res.status(400).json({ error: 'Invalid YouTube URL format' });
    }

    const info = await getVideoInfo(url);
    res.json(info);
  } catch (error) {
    console.error('Info error:', error.message);
    res.status(500).json({ error: 'Failed to fetch video info: ' + error.message });
  }
});

// API endpoint to download original quality audio (no re-encoding, bit-perfect to YouTube)
app.get('/api/download', async (req, res) => {
  try {
    const { url } = req.query;
    
    if (!url) {
      return res.status(400).json({ error: 'Please provide a YouTube URL' });
    }

    const cleanUrl = extractVideoUrl(url);
    
    // Get video title for filename
    let videoTitle = 'audio';
    try {
      const info = await getVideoInfo(cleanUrl);
      videoTitle = info.title.replace(/[^\w\s-]/gi, '').substring(0, 100) || 'audio';
    } catch (e) {
      // Continue with default
    }
    
    const safeTitle = videoTitle.replace(/[^\w\s-]/gi, '').substring(0, 80);
    const baseName = `${safeTitle || 'audio'}-${Date.now()}`;
    const downloadFile = path.join(DOWNLOADS_DIR, `${baseName}.%(ext)s`);
    
    console.log(`Downloading original quality audio: ${url}`);
    
    // Download the absolute best audio YouTube has, no re-encoding
    // Prefer m4a (AAC) for best compatibility, fall back to webm (Opus)
    const dlCmd = `"${YT_DLP}" --no-warnings --no-playlist -f "bestaudio[ext=m4a]/bestaudio[abr>0]/bestaudio" --format-sort "abr,ext" -o "${downloadFile}" "${cleanUrl}"`;
    
    console.log('Downloading audio stream (original quality)...');
    const dlResult = await execPromise(dlCmd, { 
      timeout: 600000, 
      maxBuffer: 200 * 1024 * 1024
    });
    
    // Find the downloaded file
    const files = fs.readdirSync(DOWNLOADS_DIR)
      .filter(f => f.startsWith(baseName))
      .sort((a, b) => fs.statSync(path.join(DOWNLOADS_DIR, b)).mtimeMs - fs.statSync(path.join(DOWNLOADS_DIR, a)).mtimeMs);
    
    if (files.length === 0) {
      console.error('Downloaded file not found');
      return res.status(500).json({ error: 'Download failed: output file not found' });
    }
    
    const downloadedFile = path.join(DOWNLOADS_DIR, files[0]);
    const ext = path.extname(files[0]).toLowerCase();
    console.log(`Download complete: ${files[0]}`);
    
    // Determine content type and filename extension based on actual format
    const mimeTypes = {
      '.m4a': 'audio/mp4',
      '.mp4': 'audio/mp4',
      '.webm': 'audio/webm',
      '.opus': 'audio/ogg',
      '.ogg': 'audio/ogg',
      '.mp3': 'audio/mpeg',
    };
    const contentType = mimeTypes[ext] || 'audio/mpeg';
    const downloadExt = ext === '.m4a' ? '.m4a' : ext === '.webm' ? '.webm' : '.m4a';
    
    const stat = fs.statSync(downloadedFile);
    console.log(`File ready: ${path.basename(downloadedFile)} (${(stat.size / 1024 / 1024).toFixed(1)} MB, original quality)`);
    
    // Send the file directly — no transcoding, bit-perfect original audio
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeTitle || 'audio')}${downloadExt}"`);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('X-Original-Quality', 'true');
    
    const readStream = fs.createReadStream(downloadedFile);
    readStream.pipe(res);
    
    readStream.on('end', () => {
      setTimeout(() => {
        try { fs.unlinkSync(downloadedFile); } catch (e) { /* ignore */ }
      }, 5000);
    });
    
    readStream.on('error', (err) => {
      console.error('Stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to send file' });
      }
    });
    
  } catch (error) {
    console.error('Download error:', error.message);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Download failed: ' + error.message });
    }
  }
});

// Serve the main page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:3000`);
  console.log(`YouTube to MP3 converter ready!`);
  console.log(`Downloads directory: ${DOWNLOADS_DIR}`);
});