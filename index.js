const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder,
    ChannelType,
    PermissionFlagsBits,
    EmbedBuilder,
    MessageFlags
} = require('discord.js');

const fs = require('fs');
const axios = require('axios');
const Parser = require('rss-parser');
const { Pool } = require('pg');
require('dotenv').config();

// ==========================================
// CONFIGURATION
// ==========================================

const TOKEN = process.env.TOKEN;

// TON ID PERSONNEL (modifiable)
const PROPRIETAIRE_ID = '1421193157713854497';

const INTERVALLE = 2 * 60 * 1000;

if (!TOKEN || !process.env.DATABASE_URL) {
    console.error('TOKEN ou DATABASE_URL manquant.');
    process.exit(1);
}

const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const parser = new Parser();

const client = new Client({
    intents: [GatewayIntentBits.Guilds]
});

const derniersStatuts = new Map();

let config = { guilds: {} };

let services = lireJSON('services.json', []);

function lireJSON(fichier, defaut) {
    try {
        return JSON.parse(fs.readFileSync(fichier, 'utf8'));
    } catch (erreur) {
        console.error('Erreur lecture ' + fichier + ':', erreur.message);
        return defaut;
    }
}

function sauvegarderJSON(fichier, donnees) {
    fs.writeFileSync(fichier, JSON.stringify(donnees, null, 4));
}

function dateMaintenant() {
    return new Date();
}

function lireChemin(objet, chemin) {
    if (!chemin) return objet;

    return chemin.split('.').reduce(
        (valeur, cle) => valeur?.[cle],
        objet
    );
}

function limiter(texte, longueur = 1000) {
    const resultat = String(texte || 'Information indisponible');

    return resultat.length > longueur
        ? resultat.substring(0, longueur - 3) + '...'
        : resultat;
}

// ==========================================
// PERMISSIONS CONFIG
// ==========================================

function peutConfigurer(interaction) {
    const estMoi = interaction.user.id === PROPRIETAIRE_ID;

    const estOwnerServeur =
        interaction.guild.ownerId === interaction.user.id;

    const permissions = interaction.memberPermissions;

    const estStaff =
        permissions?.has(PermissionFlagsBits.ManageMessages) ||
        permissions?.has(PermissionFlagsBits.ManageChannels);

    return estMoi || estOwnerServeur || estStaff;
}

// ==========================================
// BASE DE DONNEES
// ==========================================

async function testerConnexion() {
    await db.query(`
        CREATE TABLE IF NOT EXISTS guild_config (
            guild_id TEXT PRIMARY KEY,
            channel_id TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS initialized_services (
            service_name TEXT PRIMARY KEY
        );

        CREATE TABLE IF NOT EXISTS incidents (
            id BIGSERIAL PRIMARY KEY,
            service_name TEXT NOT NULL,
            external_id TEXT NOT NULL,
            title TEXT,
            status TEXT NOT NULL,
            started_at TIMESTAMPTZ,
            resolved_at TIMESTAMPTZ,
            UNIQUE(service_name, external_id)
        );

        CREATE TABLE IF NOT EXISTS events (
            id BIGSERIAL PRIMARY KEY,
            service_name TEXT NOT NULL,
            external_id TEXT,
            title TEXT,
            event_type TEXT,
            created_at TIMESTAMPTZ
        );

        CREATE TABLE IF NOT EXISTS rss_items (
            id BIGSERIAL PRIMARY KEY,
            service_name TEXT NOT NULL,
            item_id TEXT NOT NULL,
            title TEXT,
            created_at TIMESTAMPTZ,
            UNIQUE(service_name, item_id)
        );
    `);

    await db.query('SELECT NOW()');

    const result = await db.query(
        'SELECT guild_id, channel_id FROM guild_config'
    );

    for (const row of result.rows) {
        config.guilds[row.guild_id] = {
            channelId: row.channel_id
        };
    }

    console.log('Connexion PostgreSQL réussie !');
}

async function estInitialise(nom) {
    const resultat = await db.query(
        'SELECT 1 FROM initialized_services WHERE service_name = $1',
        [nom]
    );

    return resultat.rowCount > 0;
}

async function initialiserService(nom) {
    await db.query(`
        INSERT INTO initialized_services(service_name)
        VALUES ($1)
        ON CONFLICT DO NOTHING
    `, [nom]);
}

async function ajouterEvenement(service, id, titre, type) {
    await db.query(`
        INSERT INTO events
        (service_name, external_id, title, event_type, created_at)
        VALUES ($1, $2, $3, $4, $5)
    `, [
        service,
        id,
        titre,
        type,
        dateMaintenant()
    ]);
}

// ==========================================
// RECONNAISSANCE DES INCIDENTS
// ==========================================

function normaliserIncident(incident, index = 0) {
    if (typeof incident === 'string') {
        return {
            id: incident,
            name: incident
        };
    }

    if (!incident || typeof incident !== 'object') {
        return null;
    }

    const id =
        incident.id ??
        incident.uuid ??
        incident.incident_id ??
        incident.number ??
        incident.slug;

    const name =
        incident.name ??
        incident.title ??
        incident.message ??
        incident.description ??
        incident.summary ??
        incident.label;

    if (!name) return null;

    const etat = String(
        incident.status ??
        incident.state ??
        incident.indicator ??
        ''
    ).toLowerCase();

    if ([
        'resolved',
        'closed',
        'completed',
        'operational',
        'fixed'
    ].includes(etat)) {
        return null;
    }

    return {
        id: String(id ?? name ?? index),
        name: limiter(
            typeof name === 'object'
                ? JSON.stringify(name)
                : name,
            500
        )
    };
}

function trouverListeIncidents(data, service) {
    if (service.incidentsPath) {
        const liste = lireChemin(data, service.incidentsPath);

        if (!Array.isArray(liste)) {
            throw new Error(
                'incidentsPath ne contient pas de tableau'
            );
        }

        return liste;
    }

    if (Array.isArray(data)) {
        return data;
    }

    const chemins = [
        'incidents',
        'issues',
        'outages',
        'problems',
        'activeIncidents',
        'currentIncidents',
        'data.incidents',
        'data.issues',
        'data.outages',
        'data.problems',
        'result.incidents',
        'result.issues',
        'result.outages',
        'response.incidents',
        'response.issues',
        'status.incidents',
        'events'
    ];

    for (const chemin of chemins) {
        const valeur = lireChemin(data, chemin);

        if (Array.isArray(valeur)) {
            return valeur;
        }
    }

    const composants =
        data.components ??
        data.data?.components ??
        data.services ??
        data.data?.services;

    if (Array.isArray(composants)) {
        return composants
            .filter(composant => {
                const statut = String(
                    composant.status ??
                    composant.state ??
                    ''
                ).toLowerCase();

                return ![
                    'operational',
                    'available',
                    'online',
                    'up',
                    'ok',
                    'healthy'
                ].includes(statut);
            })
            .map(composant => ({
                id: composant.id ?? composant.name,
                name: composant.name ??
                    composant.description ??
                    'Composant indisponible'
            }));
    }

    const statutGlobal =
        data.status?.indicator ??
        data.status?.state ??
        data.indicator ??
        data.state;

    if (statutGlobal) {
        const statut = String(statutGlobal).toLowerCase();

        if ([
            'operational',
            'available',
            'online',
            'up',
            'ok',
            'healthy'
        ].includes(statut)) {
            return [];
        }

        return [{
            id: 'global-' + statut,
            name: 'Statut global : ' + statut
        }];
    }

    throw new Error(
        'Format JSON inconnu : impossible de trouver les incidents'
    );
}
// ==========================================
// RECUPERATION DES INCIDENTS
// ==========================================

async function recupererIncidents(service) {
    if (!service.url || !service.type) {
        throw new Error('Service non configuré');
    }

    const response = await axios.get(service.url, {
        timeout: 15000,
        headers: {
            'Accept': 'application/json, application/xml, text/xml, */*',
            'User-Agent': 'Statuts-Bot/1.0'
        },
        maxContentLength: 5 * 1024 * 1024
    });

    if (service.type === 'statuspage') {
        if (!response.data || typeof response.data !== 'object') {
            throw new Error('Réponse Statuspage invalide');
        }

        return trouverListeIncidents(response.data, service)
            .map((incident, index) =>
                normaliserIncident(incident, index)
            )
            .filter(Boolean);
    }

    if (service.type === 'json') {
        return trouverListeIncidents(response.data, service)
            .map((incident, index) =>
                normaliserIncident(incident, index)
            )
            .filter(Boolean);
    }

    if (service.type === 'rss') {
        const feed = await parser.parseString(response.data);

        return feed.items.map(item => ({
            id: String(
                item.guid ||
                item.id ||
                item.link ||
                item.title
            ),
            name: limiter(
                item.title || 'Nouvelle publication',
                500
            )
        }));
    }

    if (service.type === 'custom') {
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
                name: limiter(name || 'Incident sans nom', 500)
            };
        });
    }

    throw new Error('Type de service inconnu : ' + service.type);
}

// ==========================================
// ALERTES DISCORD
// ==========================================

async function envoyerAlerte(service, incident, type) {
    for (const [guildId, informations] of Object.entries(config.guilds)) {
        if (!informations.channelId) continue;

        const guilde = client.guilds.cache.get(guildId);
        if (!guilde) continue;

        const salon = guilde.channels.cache.get(informations.channelId);

        if (!salon || !salon.isTextBased()) continue;

        const debut = type === 'started';

        const embed = new EmbedBuilder()
            .setColor(debut ? 0xE74C3C : 0x2ECC71)
            .setTitle(
                debut
                    ? '🚨 Nouvelle panne détectée'
                    : '✅ Incident terminé'
            )
            .addFields(
                {
                    name: 'Service',
                    value: limiter(service, 200),
                    inline: true
                },
                {
                    name: 'Incident',
                    value: limiter(incident, 1000),
                    inline: true
                }
            )
            .setFooter({ text: 'Statuts Bot' })
            .setTimestamp();

        try {
            await salon.send({ embeds: [embed] });
        } catch (erreur) {
            console.error(
                'Erreur envoi alerte :',
                erreur.message
            );
        }
    }
}

// ==========================================
// VERIFICATION DES SERVICES
// ==========================================

async function verifierService(service) {
    if (!service.name) return;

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
            incidents,
            derniereVerification: dateMaintenant()
        });

        const initialise = await estInitialise(service.name);

        if (service.type === 'rss') {
            for (const incident of incidents) {
                const resultat = await db.query(`
                    INSERT INTO rss_items
                    (service_name, item_id, title, created_at)
                    VALUES ($1, $2, $3, $4)
                    ON CONFLICT DO NOTHING
                    RETURNING id
                `, [
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                ]);

                if (resultat.rowCount > 0) {
                    await ajouterEvenement(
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

            await initialiserService(service.name);

            console.log(service.name + ' : RSS vérifié');
            return;
        }

        if (!initialise) {
            for (const incident of incidents) {
                await db.query(`
                    INSERT INTO incidents
                    (service_name, external_id, title, status, started_at)
                    VALUES ($1, $2, $3, 'active', $4)
                    ON CONFLICT DO NOTHING
                `, [
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                ]);

                await ajouterEvenement(
                    service.name,
                    incident.id,
                    incident.name,
                    'started'
                );
            }

            await initialiserService(service.name);

            console.log(service.name + ' : première vérification');
            return;
        }

        const incidentsActuels = new Set(
            incidents.map(i => i.id)
        );

        for (const incident of incidents) {
            const ancien = await db.query(`
                SELECT * FROM incidents
                WHERE service_name = $1
                AND external_id = $2
            `, [
                service.name,
                incident.id
            ]);

            if (
                ancien.rowCount === 0 ||
                ancien.rows[0].status === 'resolved'
            ) {
                await db.query(`
                    INSERT INTO incidents
                    (service_name, external_id, title, status, started_at, resolved_at)
                    VALUES ($1, $2, $3, 'active', $4, NULL)
                    ON CONFLICT(service_name, external_id)
                    DO UPDATE SET
                        title = EXCLUDED.title,
                        status = 'active',
                        started_at = EXCLUDED.started_at,
                        resolved_at = NULL
                `, [
                    service.name,
                    incident.id,
                    incident.name,
                    dateMaintenant()
                ]);

                await ajouterEvenement(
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
                await db.query(`
                    UPDATE incidents
                    SET title = $1
                    WHERE service_name = $2
                    AND external_id = $3
                `, [
                    incident.name,
                    service.name,
                    incident.id
                ]);
            }
        }

        const anciens = await db.query(`
            SELECT * FROM incidents
            WHERE service_name = $1
            AND status = 'active'
        `, [service.name]);

        for (const ancien of anciens.rows) {
            if (!incidentsActuels.has(ancien.external_id)) {
                await db.query(`
                    UPDATE incidents
                    SET status = 'resolved', resolved_at = $1
                    WHERE service_name = $2
                    AND external_id = $3
                `, [
                    dateMaintenant(),
                    service.name,
                    ancien.external_id
                ]);

                await ajouterEvenement(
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
            service.name + ' : ' +
            incidents.length + ' incident(s)'
        );

    } catch (erreur) {
        derniersStatuts.set(service.name, {
            etat: 'erreur',
            incidents: [],
            erreur: erreur.message,
            derniereVerification: dateMaintenant()
        });

        console.error(service.name + ' :', erreur.message);
    }
}

// ==========================================
// SURVEILLANCE AUTOMATIQUE
// ==========================================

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
// ==========================================
// EMBEDS DE STATUT
// ==========================================

function creerEmbedsServices(mode) {
    const groupes = [];

    for (let i = 0; i < services.length; i += 20) {
        groupes.push(services.slice(i, i + 20));
    }

    if (groupes.length === 0) {
        groupes.push([]);
    }

    return groupes.slice(0, 10).map((groupe, index) => {
        const embed = new EmbedBuilder()
            .setColor(0x3498DB)
            .setTimestamp()
            .setFooter({
                text: `Statuts Bot • Page ${index + 1}/${Math.min(groupes.length, 10)}`
            });

        if (mode === 'status') {
            embed.setTitle('📊 Statuts Bot');

            for (const service of groupe) {
                const statut = derniersStatuts.get(service.name);

                let valeur = '⏳ En attente de vérification';

                if (!service.url || !service.type) {
                    valeur = '⚪ Non configuré';
                } else if (statut?.etat === 'erreur') {
                    valeur = '⚠️ Bot non config pour l instant';
                } else if (statut?.etat === 'ok') {
                    valeur = statut.incidents.length > 0
                        ? `🔴 ${statut.incidents.length} incident(s)`
                        : '🟢 Aucun incident';
                }

                embed.addFields({
                    name: limiter(service.name, 250),
                    value: valeur,
                    inline: true
                });
            }
        } else {
            embed.setTitle('🌐 Services surveillés');

            for (const service of groupe) {
                const statut = derniersStatuts.get(service.name);

                let valeur = '⏳ En attente';

                if (!service.url || !service.type) {
                    valeur = '⚪ Non configuré';
                } else if (statut?.etat === 'erreur') {
                    valeur = '⚠️ Source inaccessible ou format inconnu';
                } else if (statut?.etat === 'ok') {
                    valeur = '🟢 Configuré et vérifié';
                }

                embed.addFields({
                    name: limiter(service.name, 250),
                    value: valeur,
                    inline: true
                });
            }
        }

        return embed;
    });
}

// ==========================================
// COMMANDES SLASH
// ==========================================

const commandes = [
    new SlashCommandBuilder()
        .setName('config')
        .setDescription('Configurer le salon des alertes')
        .addChannelOption(option =>
            option.setName('salon')
                .setDescription('Salon des alertes')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)
        )
        .setDefaultMemberPermissions(null),

    new SlashCommandBuilder()
        .setName('status')
        .setDescription('Voir le statut des services'),

    new SlashCommandBuilder()
        .setName('incident')
        .setDescription('Voir les incidents actifs'),

    new SlashCommandBuilder()
        .setName('historique')
        .setDescription('Voir l historique des pannes')
        .addIntegerOption(option =>
            option.setName('nombre')
                .setDescription('Nombre de résultats')
                .setMinValue(1)
                .setMaxValue(20)
        ),

    new SlashCommandBuilder()
        .setName('services')
        .setDescription('Voir les services surveillés'),

    new SlashCommandBuilder()
        .setName('testalerte')
        .setDescription('Envoyer une fausse alerte de test')
].map(c => c.toJSON());

// ==========================================
// DEMARRAGE DISCORD
// ==========================================

client.once('clientReady', async () => {
    console.log(`Statuts Bot connecté : ${client.user.tag}`);

    // AFFICHER LES SERVEURS SUR LESQUELS LE BOT EST PRESENT
    console.log('========== SERVEURS DU BOT ==========');
    console.log(`Nombre de serveurs : ${client.guilds.cache.size}`);

    client.guilds.cache.forEach(guild => {
        console.log(
            `Nom : ${guild.name} | ID : ${guild.id} | Membres : ${guild.memberCount}`
        );
    });

    console.log('=====================================');

    client.user.setPresence({
        activities: [
            {
                name: 'les pannes en temps réel',
                type: 3
            }
        ],
        status: 'online'
    });

    const rest = new REST({ version: '10' }).setToken(TOKEN);

    try {
        await rest.put(
            Routes.applicationCommands(client.user.id),
            { body: commandes }
        );

        console.log('Commandes enregistrées !');
    } catch (erreur) {
        console.error('Erreur commandes :', erreur);
    }

    console.log('Surveillance activée !');

    await verifierToutesLesPannes();

    setInterval(
        verifierToutesLesPannes,
        INTERVALLE
    );
});

// ==========================================
// GESTION DES COMMANDES
// ==========================================

client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    try {

        // ======================================
        // CONFIG
        // ======================================

        if (interaction.commandName === 'config') {

            // Vérification des accès
            if (!peutConfigurer(interaction)) {
                return interaction.reply({
                    content: '⛔ Tu dois être propriétaire du serveur ou membre du staff pour utiliser cette commande.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const salon = interaction.options.getChannel('salon');

            // Vérification des permissions du BOT
            const permissions = salon.permissionsFor(
                interaction.guild.members.me
            );

            if (!permissions || !permissions.has([
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.EmbedLinks
            ])) {
                return interaction.reply({
                    content: '❌ Permissions insuffisantes pour le bot dans ce salon. Vérifie ses permissions.',
                    flags: MessageFlags.Ephemeral
                });
            }

            await db.query(`
                INSERT INTO guild_config (guild_id, channel_id)
                VALUES ($1, $2)
                ON CONFLICT (guild_id)
                DO UPDATE SET channel_id = EXCLUDED.channel_id
            `, [
                interaction.guildId,
                salon.id
            ]);

            config.guilds[interaction.guildId] = {
                channelId: salon.id
            };

            return interaction.reply({
                content: `✅ Alertes configurées dans ${salon}.`,
                flags: MessageFlags.Ephemeral
            });
        }

        // ======================================
        // TEST ALERTE
        // ======================================

        if (interaction.commandName === 'testalerte') {

            if (interaction.user.id !== PROPRIETAIRE_ID) {
                return interaction.reply({
                    content: '⛔ Accès refusé.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const informations = config.guilds[interaction.guildId];

            if (!informations?.channelId) {
                return interaction.reply({
                    content: '❌ Configure un salon avec /config.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const salon = interaction.guild.channels.cache.get(
                informations.channelId
            );

            if (!salon || !salon.isTextBased()) {
                return interaction.reply({
                    content: '❌ Salon introuvable.',
                    flags: MessageFlags.Ephemeral
                });
            }

            const embed = new EmbedBuilder()
                .setColor(0xE74C3C)
                .setTitle('🚨 ALERTE DE TEST')
                .setDescription(
                    'Ceci est une fausse panne envoyée pour tester les notifications de Statuts Bot.'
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
                    text: 'Statuts Bot • TEST'
                })
                            .setTimestamp();

            await salon.send({ embeds: [embed] });

            return interaction.reply({
                content: '✅ Alerte de test envoyée !',
                flags: MessageFlags.Ephemeral
            });
        }

        // ======================================
        // STATUS
        // ======================================

        if (interaction.commandName === 'status') {
            await interaction.deferReply();

            const embeds = creerEmbedsServices('status');

            return interaction.editReply({
                embeds
            });
        }

        // ======================================
        // INCIDENTS
        // ======================================

        if (interaction.commandName === 'incident') {
            await interaction.deferReply();

            const resultat = await db.query(`
                SELECT * FROM incidents
                WHERE status = 'active'
                ORDER BY started_at DESC
                LIMIT 20
            `);

            const embed = new EmbedBuilder()
                .setTitle('🚨 Incidents en cours')
                .setColor(0xE74C3C)
                .setFooter({
                    text: 'Statuts Bot'
                })
                .setTimestamp();

            if (resultat.rowCount === 0) {
                embed.setDescription('✅ Aucun incident actif.');
            } else {
                for (const incident of resultat.rows) {
                    embed.addFields({
                        name: limiter(incident.service_name, 250),
                        value:
                            `${limiter(incident.title, 800)}\n` +
                            `Début : ${new Date(incident.started_at).toLocaleString('fr-FR')}`
                    });
                }
            }

            return interaction.editReply({
                embeds: [embed]
            });
        }

        // ======================================
        // HISTORIQUE
        // ======================================

        if (interaction.commandName === 'historique') {
            await interaction.deferReply();

            const nombre =
                interaction.options.getInteger('nombre') || 10;

            const resultat = await db.query(`
                SELECT * FROM events
                ORDER BY id DESC
                LIMIT $1
            `, [nombre]);

            const embed = new EmbedBuilder()
                .setTitle('📚 Historique des incidents')
                .setColor(0x5865F2)
                .setFooter({
                    text: 'Statuts Bot'
                })
                .setTimestamp();

            if (resultat.rowCount === 0) {
                embed.setDescription('Aucun historique disponible.');
            } else {
                for (const evenement of resultat.rows) {
                    const types = {
                        started: ['🔴', 'Panne détectée'],
                        resolved: ['🟢', 'Incident terminé'],
                        publication: ['📢', 'Nouvelle publication']
                    };

                    const [
                        symbole,
                        texte
                    ] = types[evenement.event_type] ||
                        ['📢', 'Événement'];

                    embed.addFields({
                        name: `${symbole} ${limiter(evenement.service_name, 200)}`,
                        value:
                            `**${texte}**\n` +
                            `${limiter(evenement.title, 700)}\n` +
                            `${new Date(evenement.created_at).toLocaleString('fr-FR')}`
                    });
                }
            }

            return interaction.editReply({
                embeds: [embed]
            });
        }

        // ======================================
        // SERVICES
        // ======================================

        if (interaction.commandName === 'services') {
            return interaction.reply({
                embeds: creerEmbedsServices('services'),
                flags: MessageFlags.Ephemeral
            });
        }

    } catch (erreur) {
        console.error('Erreur commande :', erreur);

        const reponse = {
            content: '❌ Une erreur est survenue.',
            flags: MessageFlags.Ephemeral
        };

        if (interaction.deferred || interaction.replied) {
            await interaction.followUp(reponse).catch(() => {});
        } else {
            await interaction.reply(reponse).catch(() => {});
        }
    }
});

// ==========================================
// ERREURS
// ==========================================

client.on('error', erreur => {
    console.error('Erreur Discord :', erreur);
});

process.on('unhandledRejection', erreur => {
    console.error('Erreur non gérée :', erreur);
});

process.on('uncaughtException', erreur => {
    console.error('Erreur critique :', erreur);
});

// ==========================================
// CONNEXION
// ==========================================

(async () => {
    try {
        await testerConnexion();

        console.log('Base de données chargée !');

        await client.login(TOKEN);

    } catch (erreur) {
        console.error(
            'Erreur démarrage :',
            erreur.message
        );

        process.exit(1);
    }
})();
