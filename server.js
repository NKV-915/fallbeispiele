/**
 * Echtzeit-Server für den interaktiven cABCDE & SOP Rettungsdienst-Simulator
 * Hosting-Ziel: GitHub + Render.com (Web Service)
 *
 * Features:
 * - Raumcode-Verwaltung im Arbeitsspeicher (RAM) -> 100 % DSGVO-freundlich ohne Datenbank
 * - Trainer-PIN-Schutz über Umgebungsvariable TRAINER_PIN (verhindert Spoiler für Teilnehmende)
 * - Echtzeit-Synchronisation zwischen Regie-Pult, Teilnehmer-Board (Google Meet) & Smartphones
 * - Integrierter /ping Endpunkt gegen das Einschlafen im kostenlosen Render-Tarif
 * - Flexibles Datei-Serving: Findet index.html sowohl im Hauptordner als auch in /public
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: '*' },
    maxHttpBufferSize: 5e6 // 5 MB Limit für spontane Bild-Popups (komprimierte JPEGs/PNGs)
});

// Konfiguration aus Render-Umgebungsvariablen
const PORT = process.env.PORT || 3000;
const TRAINER_PIN = (process.env.TRAINER_PIN || '').trim();

// Alle aktiven Fortbildungs-Räume im Arbeitsspeicher:
// Map<roomCode, { state: Object, updatedAt: number }>
const rooms = new Map();

// Hilfsfunktion: Prüft, ob die übergebene PIN gültig ist
function isPinValid(providedPin) {
    if (!TRAINER_PIN) return true; // Falls keine PIN auf Render gesetzt wurde, ist Zugang offen
    return String(providedPin || '').trim() === TRAINER_PIN;
}

// Hilfsfunktion: Ermittelt den Pfad zur index.html (funktioniert mit oder ohne /public Unterordner)
function resolveIndexHtmlPath() {
    const publicPath = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(publicPath)) return publicPath;
    return path.join(__dirname, 'index.html');
}

// Statische Assets bereitstellen (falls public-Ordner existiert)
const publicDir = path.join(__dirname, 'public');
if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
}

// Statische Fallbeispiel-Bilder aus /images oder /public/images bereitstellen
const rootImagesDir = path.join(__dirname, 'images');
const publicImagesDir = path.join(__dirname, 'public', 'images');
if (fs.existsSync(rootImagesDir)) {
    app.use('/images', express.static(rootImagesDir));
}
if (fs.existsSync(publicImagesDir)) {
    app.use('/images', express.static(publicImagesDir));
}

// Hilfsfunktion: Listet alle abgelegten Bilder (JPG, PNG, WEBP, GIF) im GitHub-Ordner /images auf
app.get('/api/images', (_req, res) => {
    const found = new Set();
    const allowedExt = /\.(jpe?g|png|webp|gif|svg)$/i;

    [rootImagesDir, publicImagesDir].forEach((dir) => {
        if (fs.existsSync(dir)) {
            try {
                fs.readdirSync(dir).forEach((file) => {
                    if (allowedExt.test(file)) {
                        found.add(`/images/${file}`);
                    }
                });
            } catch (err) {
                console.error('Fehler beim Lesen des Bilder-Ordners:', err);
            }
        }
    });

    res.status(200).json({ images: Array.from(found).sort() });
});

// 1. Keep-Alive Endpunkt für Render Free Tier (wird vom offenen Regie-Pult alle 4 Min. angepingt)
app.get('/ping', (_req, res) => {
    res.status(200).json({ ok: true, timestamp: Date.now() });
});

// 2. Info-Endpunkt zur automatischen Cloud-Erkennung im Frontend
app.get('/api/info', (_req, res) => {
    res.status(200).json({
        cloudMode: true,
        pinRequired: Boolean(TRAINER_PIN)
    });
});

// 3. Hauptroute liefert immer die Single-File App (index.html) aus
app.get('/', (_req, res) => {
    const indexPath = resolveIndexHtmlPath();
    if (!fs.existsSync(indexPath)) {
        return res
            .status(404)
            .send('index.html wurde nicht gefunden. Bitte lege index.html ins Hauptverzeichnis oder in /public ab.');
    }
    res.sendFile(indexPath);
});

// Hilfsfunktion: Zählt aktuell verbundene Smartphones in einem Raum und informiert die Regie
function broadcastParticipantCount(roomCode) {
    if (!roomCode) return;
    const roomChannel = `room:${roomCode}`;
    const socketsInRoom = io.sockets.adapter.rooms.get(roomChannel);
    let studentCount = 0;

    if (socketsInRoom) {
        for (const socketId of socketsInRoom) {
            const clientSocket = io.sockets.sockets.get(socketId);
            if (clientSocket && clientSocket.data.role === 'student') {
                studentCount++;
            }
        }
    }

    io.to(roomChannel).emit('room:participants', { roomCode, studentCount });
}

// 4. Echtzeit-Kommunikation über Socket.IO
io.on('connection', (socket) => {
    socket.data.isInstructor = !TRAINER_PIN;
    socket.data.role = 'guest';
    socket.data.roomCode = null;

    // A) Trainer-PIN Authentifizierung
    socket.on('instructor:auth', (payload = {}, callback) => {
        if (isPinValid(payload.pin)) {
            socket.data.isInstructor = true;
            socket.data.role = 'instructor';
            if (typeof callback === 'function') callback({ ok: true });
        } else {
            if (typeof callback === 'function') {
                callback({ ok: false, error: 'Falsche Trainer-PIN. Zugriff verweigert.' });
            }
        }
    });

    // B) Trainer eröffnet oder übernimmt einen Raum
    socket.on('instructor:joinRoom', (payload = {}, callback) => {
        try {
            const { roomCode, state, pin } = payload;
            if (!isPinValid(pin) && !socket.data.isInstructor) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Nicht autorisiert.' });
                return;
            }

            const cleanCode = String(roomCode || '').trim();
            if (!cleanCode || !state) return;

            // Falls der Trainer vorher in einem anderen Raum war, alten Kanal verlassen
            if (socket.data.roomCode && socket.data.roomCode !== cleanCode) {
                socket.leave(`room:${socket.data.roomCode}`);
            }

            socket.data.isInstructor = true;
            socket.data.role = 'instructor';
            socket.data.roomCode = cleanCode;
            socket.join(`room:${cleanCode}`);

            rooms.set(cleanCode, {
                state,
                updatedAt: Date.now()
            });

            // Alle verbundenen Teilnehmer-Boards & Smartphones im Raum synchronisieren
            socket.to(`room:${cleanCode}`).emit('room:stateUpdated', state);
            broadcastParticipantCount(cleanCode);

            if (typeof callback === 'function') callback({ ok: true });
        } catch (err) {
            console.error('Fehler bei instructor:joinRoom:', err);
        }
    });

    // C) Trainer synchronisiert Befunde, Vitalwerte, Bild-Popups oder neue Live-Fragen
    socket.on('instructor:syncState', (payload = {}) => {
        try {
            if (!socket.data.isInstructor) return;
            const cleanCode = String(payload.roomCode || socket.data.roomCode || '').trim();
            if (!cleanCode || !payload.state) return;

            socket.data.roomCode = cleanCode;
            socket.join(`room:${cleanCode}`);

            rooms.set(cleanCode, {
                state: payload.state,
                updatedAt: Date.now()
            });

            socket.to(`room:${cleanCode}`).emit('room:stateUpdated', payload.state);
        } catch (err) {
            console.error('Fehler bei instructor:syncState:', err);
        }
    });

    // D) Geteiltes Teilnehmer-Board (Google Meet Fenster) tritt dem Raum bei
    socket.on('board:joinRoom', (payload = {}) => {
        try {
            const cleanCode = String(payload.roomCode || '').trim();
            if (!cleanCode) return;

            socket.data.role = 'board';
            socket.data.roomCode = cleanCode;
            socket.join(`room:${cleanCode}`);

            const existingRoom = rooms.get(cleanCode);
            if (existingRoom && existingRoom.state) {
                socket.emit('room:stateUpdated', existingRoom.state);
            }
        } catch (err) {
            console.error('Fehler bei board:joinRoom:', err);
        }
    });

    // E) Lernende treten per Smartphone & 4-stelligem Raumcode bei
    socket.on('student:joinRoom', (payload = {}, callback) => {
        try {
            const cleanCode = String(payload.roomCode || '').trim();
            const nickname = String(payload.nickname || 'Anonym').trim().slice(0, 24) || 'Anonym';

            const existingRoom = rooms.get(cleanCode);
            if (!existingRoom || !existingRoom.state) {
                if (typeof callback === 'function') {
                    callback({
                        ok: false,
                        error: `Raumcode "${cleanCode}" ist aktuell nicht aktiv. Bitte Code am geteilten Bildschirm prüfen.`
                    });
                }
                return;
            }

            if (socket.data.roomCode && socket.data.roomCode !== cleanCode) {
                const prevCode = socket.data.roomCode;
                socket.leave(`room:${prevCode}`);
                broadcastParticipantCount(prevCode);
            }

            socket.data.role = 'student';
            socket.data.roomCode = cleanCode;
            socket.data.nickname = nickname;
            socket.join(`room:${cleanCode}`);

            broadcastParticipantCount(cleanCode);

            if (typeof callback === 'function') {
                callback({ ok: true, state: existingRoom.state });
            }
        } catch (err) {
            console.error('Fehler bei student:joinRoom:', err);
            if (typeof callback === 'function') {
                callback({ ok: false, error: 'Verbindungsfehler beim Raumbeitritt.' });
            }
        }
    });

    // F) Lernende senden Wortwolken-Begriffe, Kurzantworten oder Abstimmungen ein
    socket.on('student:submitResponse', (payload = {}, callback) => {
        try {
            const cleanCode = String(payload.roomCode || socket.data.roomCode || '').trim();
            const existingRoom = rooms.get(cleanCode);

            if (!existingRoom || !existingRoom.state || !existingRoom.state.interaction) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Raum nicht mehr aktiv.' });
                return;
            }

            const ia = existingRoom.state.interaction;
            if (!ia.active) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Diese Fragerunde ist bereits geschlossen.' });
                return;
            }

            if (payload.roundId && payload.roundId !== ia.roundId) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Es wurde inzwischen eine neue Frage gestartet.' });
                return;
            }

            // Mehrfachabstimmung bei Single-Choice Polls pro Verbindung unterbinden
            if (ia.type === 'poll') {
                if (socket.data.votedRoundId === ia.roundId) {
                    if (typeof callback === 'function') callback({ ok: false, error: 'Du hast in dieser Runde bereits abgestimmt.' });
                    return;
                }
                socket.data.votedRoundId = ia.roundId;
            }

            const rawEntries = Array.isArray(payload.entries) ? payload.entries.slice(0, 3) : [];
            const author = String(payload.author || socket.data.nickname || 'Anonym').trim().slice(0, 24) || 'Anonym';
            const time = String(payload.time || 'Live').trim().slice(0, 12);

            if (!Array.isArray(ia.responses)) ia.responses = [];

            let addedCount = 0;
            rawEntries.forEach((entry) => {
                const cleanText = String(entry || '').trim().slice(0, 200);
                if (!cleanText) return;
                ia.responses.push({
                    id: `resp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
                    text: cleanText,
                    author,
                    time,
                    pinned: false
                });
                addedCount++;
            });

            if (addedCount === 0) {
                if (typeof callback === 'function') callback({ ok: false, error: 'Leere Antwort konnte nicht gesendet werden.' });
                return;
            }

            existingRoom.updatedAt = Date.now();

            // Sofort an Regie-Pult, Google-Meet-Whiteboard und alle Teilnehmer pushen
            io.to(`room:${cleanCode}`).emit('room:stateUpdated', existingRoom.state);

            if (typeof callback === 'function') callback({ ok: true });
        } catch (err) {
            console.error('Fehler bei student:submitResponse:', err);
            if (typeof callback === 'function') callback({ ok: false, error: 'Antwort konnte nicht verarbeitet werden.' });
        }
    });

    // G) Verbindung getrennt -> Teilnehmerzähler aktualisieren
    socket.on('disconnect', () => {
        if (socket.data.roomCode) {
            broadcastParticipantCount(socket.data.roomCode);
        }
    });
});

// 5. Automatische RAM-Bereinigung (DSGVO-konform: löscht inaktive Räume nach 12 Stunden rückstandslos)
const ROOM_TTL_MS = 12 * 60 * 60 * 1000;
setInterval(() => {
    const now = Date.now();
    for (const [code, room] of rooms.entries()) {
        if (now - (room.updatedAt || 0) > ROOM_TTL_MS) {
            rooms.delete(code);
        }
    }
}, 30 * 60 * 1000);

server.listen(PORT, () => {
    console.log(`RD-Simulator Live-Server läuft auf Port ${PORT}`);
    console.log(`Trainer-PIN-Schutz: ${TRAINER_PIN ? 'AKTIV' : 'DEAKTIVIERT (TRAINER_PIN nicht gesetzt)'}`);
});
