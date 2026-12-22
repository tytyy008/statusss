
const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    EmbedBuilder
} = require('discord.js');

const fs = require('fs');
const axios = require('axios');
const Parser = require('rss-parser');
const { DatabaseSync } = require('node:sqlite');
require('dotenv').config();

// ======================================
// CONFIGURATION
// ======================================

const TOKEN = process.env.TOKEN;
const PROPRIETAIRE_ID = '1421193157713854497';
const INTERVALLE = 2 * 60 * 1000;

if (!TOKEN) {
    console.error('ERREUR : TOKEN absent du fichier .env');
    process.exit(1);
}

const parser = new Parser();

const client = new Client({
    intents: [GatewayIntentBits.Guilds]
});

// ======================================
// FICHIERS JSON
// ======================================

function lireJSON(fichier, valeurDefaut) {
    try {
        return JSON.parse(fs.readFileSync(fichier, 'utf8'));
    } catch (erreur) {
        return valeurDefaut;
    }
}

function sauvegarderJSON(fichier, donnees) {
    fs.writeFileSync(
        fichier,
        JSON.stringify(donnees, null, 4),
        'utf8'
    );
}

let config = lireJSON('config.json', { guilds: {} });
let services = lireJSON('services.json', []);

if (!config.guilds) {
    config = { guilds: {} };
}

// ======================================
// BASE DE DONNEES SQLITE
// ======================================

const db = new DatabaseSync('status.db');

db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS incidents (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_name TEXT NOT NULL,
        external_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        resolved_at TEXT,
        UNIQUE(service_name, external_id)
    );

    CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        service_name TEXT NOT NULL,
        external_id TEXT,
        title TEXT NOT NULL,
        event_type TEXT NOT NULL,
        created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS initialized_services (
        service_name TEXT PRIMARY KEY
    );

    CREATE TABLE IF NOT EXISTS rss_items (
        service_name TEXT NOT NULL,
        item_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY(service_name, item_id)
    );
`);

console.log('Base de données SQLite chargée !');

// ======================================
// OUTILS
// ======================================

function dateMaintenant() {
    return new Date().toISOString();
}

function lireChemin(objet, chemin) {
    return chemin.split('.').reduce(
        (valeur, cle) => valeur?.[cle],
        objet
    );
}

function estInitialise(nom) {
    return !!db.prepare(
        'SELECT service_name FROM initialized_services WHERE service_name = ?'
    ).get(nom);
}

function initialiserService(nom) {
    db.prepare(
        'INSERT OR IGNORE INTO initialized_services(service_name) VALUES (?)'
    ).run(nom);
}

function ajouterEvenement(service, id, titre, type) {
    db.prepare(`
        INSERT INTO events
        (service_name, external_id, title, event_type, created_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(service, id, titre, type, dateMaintenant());
}

// ======================================
// RECUPERATION DES INCIDENTS
// ======================================

async function recupererIncidents(service) {

    if (!service.url || !service.type) {
        throw new Error('Service non configuré');
    }

    // STATUSPAGE
    if (service.type === 'statuspage') {
        const response = await axios.get(service.url, {
            timeout: 15000
        });

        const incidents = response.data.incidents || [];

        return incidents.map(incident => ({
            id: String(incident.id),
            name: incident.name || 'Incident sans nom'
        }));
    }

    // RSS
    if (service.type === 'rss') {
        const response = await axios.get(service.url, {
            timeout: 15000
        });

        const feed = await parser.parseString(response.data);

        return feed.items.map(item => ({
            id: String(item.guid || item.link || item.title),
            name: item.title || 'Nouvelle publication'
        }));
    }

    // API PERSONNALISEE
    if (service.type === 'custom') {
        const response = await axios.get(service.url, {
            timeout: 15000
        });

        const incidents = lireChemin(
            response.data,
            service.incidentsPath
        );

        if (!Array.isArray(incidents)) {
            throw new Error('Format API personnalisé invalide');
        }

        return incidents.map(incident => {
            const id = lireChemin(incident, service.idField);
            const name = lireChemin(incident, service.nameField);

            if (id === undefined || id === null) {
                throw new Error('ID incident manquant');
            }

            return {
                id: String(id),
                name: String(name || 'Incident sans nom')
            };
        });
    }

    throw new Error('Type de service inconnu');
}

// ======================================
// ENVOI DES ALERTES DISCORD
// ======================================

async function envoyerAlerte(service, incident, type) {

    const guildes = Object.entries(config.guilds);

    for (const [guildId, informations] of guildes) {

        if (!informations.channelId) continue;

        const guilde = client.guilds.cache.get(guildId);
        if (!guilde) continue;

        const salon = guilde.channels.cache.get(
            informations.channelId
        );

        if (!salon || !salon.isTextBased()) continue;

        const debut = type === 'started';

        const embed = new EmbedBuilder()
            .setColor(debut ? 0xE74C3C : 0x2ECC71)
            .setTitle(
                debut
                    ? '🚨 Nouvelle panne détectée'
                    : '✅ Incident terminé ou retiré'
            )
            .addFields(
                {
                    name: 'Service',
                    value: service,
                    inline: true
                },
                {
                    name: 'Incident',
                    value: incident,
                    inline: true
                }
            )
            .setFooter({
                text: 'ZOONIXE STATUS'
            })
            .setTimestamp();

        try {
            await salon.send({ embeds: [embed] });
        } catch (erreur) {
            console.error(
                `Impossible d'envoyer une alerte sur ${guilde.name}:`,
                erreur.message
            );
        }
    }
}

// ======================================
// VERIFICATION D'UN SERVICE
// ======================================

const derniersStatuts = new Map();

async function verifierService(service) {

    if (!service.url || !service.type) {
        derniersStatuts.set(service.name, {
            etat: 'non_configure',
            incidents: []
        });

        return;
    }

    try {
        const incidents = await recupererIncidents(service);

        derniersStatuts.set(service.name, {
            etat: 'ok',
            incidents
        });

        const initialise = estInitialise(service.name);

        // RSS : nouvelles publications uniquement.
        if (service.type === 'rss') {

            for (const incident of incidents) {

                const resultat = db.prepare(`
                    INSERT OR IGNORE INTO rss_items
                    (service_name, item_id, title, created_at)
                    VALUES (?, ?, ?, ?)
                `).run(
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                );

                if (resultat.changes > 0) {
                    ajouterEvenement(
                        service.name,
                        incident.id,
                        incident.name,
                        'publication'
                    );

                    if (initialise) {
                        await envoyerAlerte(
                            service.name,
                            incident.name,
                            'started'
                        );
                    }
                }
            }

            initialiserService(service.name);
            console.log(`${service.name} : RSS vérifié`);
            return;
        }

        // PREMIERE VERIFICATION :
        // On enregistre les pannes existantes sans alerter.
        if (!initialise) {

            for (const incident of incidents) {

                db.prepare(`
                    INSERT OR IGNORE INTO incidents
                    (service_name, external_id, title, status, started_at)
                    VALUES (?, ?, ?, 'active', ?)
                `).run(
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                );

                ajouterEvenement(
                    service.name,
                    incident.id,
                    incident.name,
                    'started'
                );
            }

            initialiserService(service.name);

            console.log(
                `${service.name} : première vérification effectuée`
            );

            return;
        }

        const incidentsActuels = new Set(
            incidents.map(incident => incident.id)
        );

        // NOUVELLES PANNES
        for (const incident of incidents) {

            const ancien = db.prepare(`
                SELECT * FROM incidents
                WHERE service_name = ?
                AND external_id = ?
            `).get(service.name, incident.id);

            if (!ancien || ancien.status === 'resolved') {

                db.prepare(`
                    INSERT INTO incidents
                    (service_name, external_id, title, status, started_at, resolved_at)
                    VALUES (?, ?, ?, 'active', ?, NULL)
                    ON CONFLICT(service_name, external_id)
                    DO UPDATE SET
                        title = excluded.title,
                        status = 'active',
                        started_at = excluded.started_at,
                        resolved_at = NULL
                `).run(
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                );

                ajouterEvenement(
                    service.name,
                    incident.id,
                    incident.name,
                    'started'
                );

                await envoyerAlerte(
                    service.name,
                    incident.name,
                    'started'
                );
            } else {
                db.prepare(`
                    UPDATE incidents
                    SET title = ?
                    WHERE service_name = ?
                    AND external_id = ?
                `).run(
                    incident.name,
                    service.name,
                    incident.id
                );
            }
        }

        // INCIDENTS DISPARUS DE L'API
        const anciens = db.prepare(`
            SELECT * FROM incidents
            WHERE service_name = ?
            AND status = 'active'
        `).all(service.name);

        for (const ancien of anciens) {

            if (!incidentsActuels.has(ancien.external_id)) {

                db.prepare(`
                    UPDATE incidents
                    SET status = 'resolved', resolved_at = ?
                    WHERE service_name = ?
                    AND external_id = ?
                `).run(
                    dateMaintenant(),
                    service.name,
                    ancien.external_id
                );

                ajouterEvenement(
                    service.name,
                    ancien.external_id,
                    ancien.title,
                    'resolved'
                );

                await envoyerAlerte(
                    service.name,
                    ancien.title,
                    'resolved'
                );
            }
        }

        console.log(
            `${service.name} : ${incidents.length} incident(s)`
        );

    } catch (erreur) {

        derniersStatuts.set(service.name, {
            etat: 'erreur',
            incidents: []
        });

        console.error(
            `${service.name} : erreur API :`,
            erreur.message
        );
    }
}

// ======================================
// SURVEILLANCE AUTOMATIQUE
// ======================================

let verificationEnCours = false;

async function verifierToutesLesPannes() {

    if (verificationEnCours) return;

    verificationEnCours = true;

    try {
        for (const service of services) {
            await verifierService(service);
        }
    } finally {
        verificationEnCours = false;
    }
}

// ======================================
// COMMANDES DISCORD
// ======================================

const commandes = [

    new SlashCommandBuilder()
        .setName('config')
        .setDescription('Configurer le salon des alertes')
        .addChannelOption(option =>
            option
                .setName('salon')
                .setDescription('Salon qui recevra les alertes')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
        )
        .setDefaultMemberPermissions(
            PermissionFlagsBits.ManageGuild
        ),

    new SlashCommandBuilder()
        .setName('status')
        .setDescription('Voir le statut de tous les services'),

    new SlashCommandBuilder()
        .setName('incident')
        .setDescription('Voir les incidents actuellement actifs'),

    new SlashCommandBuilder()
        .setName('historique')
        .setDescription('Consulter l historique des pannes')
        .addIntegerOption(option =>
            option
                .setName('nombre')
                .setDescription('Nombre de résultats (1 à 20)')
                .setMinValue(1)
                .setMaxValue(20)
        ),

    new SlashCommandBuilder()
        .setName('services')
        .setDescription('Voir les services surveillés'),

        new SlashCommandBuilder()
    .setName('testalerte')
    .setDescription('Envoyer une fausse alerte de test'),

].map(command => command.toJSON());

// ======================================
// DEMARRAGE DU BOT
// ======================================

client.once('clientReady', async () => {
client.once('clientReady', () => {
    console.log(`Connecté en tant que ${client.user.tag}`);

    client.user.setPresence({
        activities: [{
            name: 'TOUT EST BON',
            type: 3
        }],
        status: 'online'
    });
});
    console.log('================================');
    console.log('ZOONIXE STATUS EST EN LIGNE !');
    console.log('================================');

    const rest = new REST({ version: '10' })
        .setToken(TOKEN);

    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commandes }
        );

        console.log('Commandes globales enregistrées !');
    } catch (erreur) {
        console.error(
            'Erreur enregistrement commandes :',
            erreur
        );
    }

    console.log('Surveillance automatique activée !');

    await verifierToutesLesPannes();

    setInterval(
        verifierToutesLesPannes,
        INTERVALLE
    );
});

// ======================================
// GESTION DES COMMANDES
// ======================================

client.on('interactionCreate', async interaction => {

    if (!interaction.isChatInputCommand()) return;

    // TEST ALERTE - PROPRIETAIRE UNIQUEMENT
if (interaction.commandName === 'testalerte') {

    if (interaction.user.id !== PROPRIETAIRE_ID) {
        return interaction.reply({
            content: '⛔ Tu n as pas accès à cette commande.',
            ephemeral: true
        });
    }

    const informations = config.guilds[interaction.guildId];

    if (!informations || !informations.channelId) {
        return interaction.reply({
            content: '❌ Aucun salon configuré avec /config.',
            ephemeral: true
        });
    }

    const salon = interaction.guild.channels.cache.get(
        informations.channelId
    );

    if (!salon || !salon.isTextBased()) {
        return interaction.reply({
            content: '❌ Salon introuvable.',
            ephemeral: true
        });
    }

    const embed = new EmbedBuilder()
        .setColor(0xE74C3C)
        .setTitle('🚨 ALERTE DE TEST')
        .setDescription(
            'Ceci est une fausse panne envoyée pour tester les notifications de ZOONIXE STATUS. LE BOT ET DONC OPPERATIONELLE DESOLE DE LA GENE OCCASIONNe '
        )
        .addFields(
            {
                name: 'Service',
                value: 'Xbox Live (TEST)',
                inline: true
            },
            {
                name: 'Statut',
                value: '🔴 Incident simulé',
                inline: true
            }
        )
        .setFooter({
            text: 'ZOONIXE STATUS • TEST'
        })
        .setTimestamp();

    await salon.send({ embeds: [embed] });

    return interaction.reply({
        content: '✅ Alerte de test envoyée !',
        ephemeral: true
    });
}

    try {

        // CONFIG
        if (interaction.commandName === 'config') {

            const salon = interaction.options.getChannel('salon');

            const permissions = salon.permissionsFor(
                interaction.guild.members.me
            );

            if (
                !permissions ||
                !permissions.has([
                    PermissionFlagsBits.ViewChannel,
                    PermissionFlagsBits.SendMessages,
                    PermissionFlagsBits.EmbedLinks
                ])
            ) {
                return interaction.reply({
                    content: '❌ Je ne peux pas envoyer de messages et d embeds dans ce salon.',
                    ephemeral: true
                });
            }

            config.guilds[interaction.guildId] = {
                channelId: salon.id
            };

            sauvegarderJSON('config.json', config);

            return interaction.reply({
                content: `✅ Les alertes seront envoyées dans ${salon}.`,
                ephemeral: true
            });
        }

        // STATUS
        if (interaction.commandName === 'status') {

            await interaction.deferReply();

            const embed = new EmbedBuilder()
                .setTitle('📊 ZOONIXE STATUS')
                .setColor(0x3498DB)
                .setTimestamp();

            for (const service of services.slice(0, 25)) {

                const statut = derniersStatuts.get(service.name);

                let valeur = '⏳ En attente de vérification';

                if (!service.url || !service.type) {
                    valeur = '⚪ Non configuré';
                } else if (statut?.etat === 'erreur') {
                    valeur = '⚠️ Impossible à vérifier';
                } else if (statut?.etat === 'ok') {

                    const nombre = statut.incidents.length;

                    valeur = nombre > 0
                        ? `🔴 ${nombre} incident(s)`
                        : '🟢 Aucun incident signalé';
                }

                embed.addFields({
                    name: service.name,
                    value: valeur,
                    inline: true
                });
            }

            return interaction.editReply({
                embeds: [embed]
            });
        }

        // INCIDENTS ACTIFS
        if (interaction.commandName === 'incident') {

            const incidents = db.prepare(`
                SELECT * FROM incidents
                WHERE status = 'active'
                ORDER BY started_at DESC
                LIMIT 20
            `).all();

            const embed = new EmbedBuilder()
                .setTitle('🚨 Incidents en cours')
                .setColor(0xE74C3C)
                .setTimestamp();

            if (incidents.length === 0) {
                embed.setDescription(
                    '✅ Aucun incident enregistré comme actif.'
                );
            } else {
                for (const incident of incidents) {
                    embed.addFields({
                        name: incident.service_name,
                        value:
                            `${incident.title}\n` +
                            `Début : ${new Date(incident.started_at).toLocaleString('fr-FR')}`,
                        inline: false
                    });
                }
            }

            return interaction.reply({
                embeds: [embed]
            });
        }

        // HISTORIQUE
        if (interaction.commandName === 'historique') {

            const nombre = interaction.options.getInteger('nombre') || 10;

            const evenements = db.prepare(`
                SELECT * FROM events
                ORDER BY id DESC
                LIMIT ?
            `).all(nombre);

            const embed = new EmbedBuilder()
                .setTitle('📚 Historique des incidents')
                .setColor(0x5865F2)
                .setTimestamp();

            if (evenements.length === 0) {
                embed.setDescription(
                    'Aucun historique disponible pour le moment.'
                );
            } else {
                for (const evenement of evenements) {

                    let symbole = '📢';
                    let texte = 'Nouvelle publication';

                    if (evenement.event_type === 'started') {
                        symbole = '🔴';
                        texte = 'Panne détectée';
                    }

                    if (evenement.event_type === 'resolved') {
                        symbole = '🟢';
                        texte = 'Incident terminé ou retiré';
                    }

                    embed.addFields({
                        name: `${symbole} ${evenement.service_name}`,
                        value:
                            `**${texte}**\n` +
                            `${evenement.title}\n` +
                            `${new Date(evenement.created_at).toLocaleString('fr-FR')}`,
                        inline: false
                    });
                }
            }

            return interaction.reply({
                embeds: [embed]
            });
        }

        // SERVICES
        if (interaction.commandName === 'services') {

            const embed = new EmbedBuilder()
                .setTitle('🌐 Services surveillés')
                .setColor(0x3498DB);

            for (const service of services.slice(0, 25)) {

                const configure = service.url && service.type;

                embed.addFields({
                    name: service.name,
                    value: configure
                        ? '🟢 Configuré'
                        : '⚪ En attente de configuration',
                    inline: true
                });
            }

            return interaction.reply({
                embeds: [embed],
                ephemeral: true
            });
        }

    } catch (erreur) {

        console.error('Erreur commande :', erreur);

        const reponse = {
            content: '❌ Une erreur est survenue pendant cette commande.',
            ephemeral: true
        };

        if (interaction.deferred || interaction.replied) {
            await interaction.followUp(reponse).catch(() => {});
        } else {
            await interaction.reply(reponse).catch(() => {});
        }
    }
});

// ======================================
// ERREURS
// ======================================

client.on('error', erreur => {
    console.error('Erreur Discord :', erreur);
});

process.on('unhandledRejection', erreur => {
    console.error('Erreur non gérée :', erreur);
});

// ======================================
// CONNEXION
// ======================================

client.login(TOKEN);
