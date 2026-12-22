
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
const { Pool } = require('pg');
require('dotenv').config();

// CONFIG
const TOKEN = process.env.TOKEN;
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

// JSON
function lireJSON(fichier, defaut) {
    try {
        return JSON.parse(fs.readFileSync(fichier, 'utf8'));
    } catch {
        return defaut;
    }
}

function sauvegarderJSON(fichier, donnees) {
    fs.writeFileSync(fichier, JSON.stringify(donnees, null, 4));
}

let config = { guilds: {} };
let services = lireJSON('services.json', []);

if (!config.guilds) config = { guilds: {} };

const derniersStatuts = new Map();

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

// BASE DE dDONNEES
async function testerConnexion() {
    await db.query(`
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
    const result = await db.query('SELECT guild_id, channel_id FROM guild_config');

for (const row of result.rows) {
    config.guilds[row.guild_id] = {
        channelId: row.channel_id
    };
}

    console.log('Connexion Supabase réussie !');
}

async function estInitialise(nom) {
    const resultat = await db.query(
        'SELECT 1 FROM initialized_services WHERE service_name = $1',
        [nom]
    );

    return resultat.rowCount > 0;
}

async function initialiserService(nom) {
    await db.query(
        'INSERT INTO initialized_services(service_name) VALUES ($1) ON CONFLICT DO NOTHING',
        [nom]
    );
}

async function ajouterEvenement(service, id, titre, type) {
    await db.query(`
        INSERT INTO events
        (service_name, external_id, title, event_type, created_at)
        VALUES ($1, $2, $3, $4, $5)
    `, [service, id, titre, type, dateMaintenant()]);
}

// RECUPERATION DES INCIDENTS
async function recupererIncidents(service) {
    if (!service.url || !service.type) {
        throw new Error('Service non configuré');
    }

    if (service.type === 'statuspage') {
        const response = await axios.get(service.url, {
            timeout: 15000
        });

        return (response.data.incidents || []).map(i => ({
            id: String(i.id),
            name: i.name || 'Incident sans nom'
        }));
    }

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

        return incidents.map(i => {
            const id = lireChemin(i, service.idField);
            const name = lireChemin(i, service.nameField);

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

// ALERTES DISCORD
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
            .setTitle(debut ? '🚨 Nouvelle panne détectée' : '✅ Incident terminé')
            .addFields(
                { name: 'Service', value: service, inline: true },
                { name: 'Incident', value: incident, inline: true }
            )
            .setFooter({ text: 'ZOONIXE STATUS' })
            .setTimestamp();

        try {
            await salon.send({ embeds: [embed] });
        } catch (erreur) {
            console.error('Erreur envoi alerte :', erreur.message);
        }
    }
}

// VERIFICATION DES SERVICES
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
            incidents
        });

        const initialise = await estInitialise(service.name);

        // RSS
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

        // PREMIERE VERIFICATION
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

        // NOUVELLES PANNES
        for (const incident of incidents) {
            const ancien = await db.query(`
                SELECT * FROM incidents
                WHERE service_name = $1
                AND external_id = $2
            `, [service.name, incident.id]);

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

        // PANNES TERMINEES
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

        console.log(service.name + ' : ' + incidents.length + ' incident(s)');

    } catch (erreur) {
        derniersStatuts.set(service.name, {
            etat: 'erreur',
            incidents: []
        });

        console.error(service.name + ' :', erreur.message);
    }
}

// SURVEILLANCE AUTOMATIQUE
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

// COMMANDES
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
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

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


 // DEMARRAGE DISCORD
client.once('clientReady', async () => {
    console.log(`Connecté en tant que ${client.user.tag}`);

    // PRESENCE
    client.user.setPresence({
        activities: [{ name: 'TOUT VA BIEN !', type: 3 }],
        status: 'online'
    });

    // MESSAGE DE RECONFIGURATION
    for (const [guildId, informations] of Object.entries(config.guilds)) {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        const channel = guild.channels.cache.get(informations.channelId);

        if (channel && channel.isTextBased() && typeof channel.send === 'function') {
            try {
                await channel.send({
                    content: '@everyone Veuillez reconfigurer le bot avec /config !',
                    allowedMentions: { parse: ['everyone'] }
                });
            } catch (erreur) {
                console.error('Erreur message démarrage :', erreur.message);
            }
        }
    }

    // ENREGISTREMENT DES COMMANDES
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

    setInterval(verifierToutesLesPannes, INTERVALLE);
});

// GESTION DES COMMANDES
client.on('interactionCreate', async interaction => {
    if (!interaction.isChatInputCommand()) return;

    try {
        // CONFIG
        if (interaction.commandName === 'config') {
            const salon = interaction.options.getChannel('salon');

            const permissions = salon.permissionsFor(
                interaction.guild.members.me
            );

            if (!permissions || !permissions.has([
                PermissionFlagsBits.ViewChannel,
                PermissionFlagsBits.SendMessages,
                PermissionFlagsBits.EmbedLinks
            ])) {
                return interaction.reply({
                    content: '❌ Permissions insuffisantes.',
                    ephemeral: true
                });
            }

          await db.query(`
    INSERT INTO guild_config (guild_id, channel_id)
    VALUES ($1, $2)
    ON CONFLICT (guild_id)
    DO UPDATE SET channel_id = EXCLUDED.channel_id
`, [interaction.guildId, salon.id]);

config.guilds[interaction.guildId] = {
    channelId: salon.id
};
            return interaction.reply({
                content: `✅ Alertes configurées dans ${salon}.`,
                ephemeral: true
            });
        }

        // TEST ALERTE
        if (interaction.commandName === 'testalerte') {
            if (interaction.user.id !== PROPRIETAIRE_ID) {
                return interaction.reply({
                    content: '⛔ Accès refusé.',
                    ephemeral: true
                });
            }

            const informations = config.guilds[interaction.guildId];

            if (!informations?.channelId) {
                return interaction.reply({
                    content: '❌ Configure un salon avec /config.',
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
                .setDescription('Ceci est une fausse panne envoyée pour tester les notifications de ZOONIXE STATUS.')
                .addFields(
                    { name: 'Service', value: 'Xbox Live (TEST)', inline: true },
                    { name: 'Statut', value: '🔴 Incident simulé', inline: true }
                )
                .setFooter({ text: 'ZOONIXE STATUS • TEST' })
                .setTimestamp();

            await salon.send({ embeds: [embed] });

            return interaction.reply({
                content: '✅ Alerte de test envoyée !',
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

                let valeur = '⏳ En attente';

                if (!service.url || !service.type) {
                    valeur = '⚪ Non configuré';
                } else if (statut?.etat === 'erreur') {
                    valeur = '⚠️ Impossible à vérifier';
                } else if (statut?.etat === 'ok') {
                    valeur = statut.incidents.length > 0
                        ? `🔴 ${statut.incidents.length} incident(s)`
                        : '🟢 Aucun incident';
                }

                embed.addFields({
                    name: service.name,
                    value: valeur,
                    inline: true
                });
            }

            return interaction.editReply({ embeds: [embed] });
        }

        // INCIDENTS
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
                .setTimestamp();

            if (resultat.rowCount === 0) {
                embed.setDescription('✅ Aucun incident actif.');
            } else {
                for (const incident of resultat.rows) {
                    embed.addFields({
                        name: incident.service_name,
                        value: `${incident.title}\nDébut : ${new Date(incident.started_at).toLocaleString('fr-FR')}`
                    });
                }
            }

            return interaction.editReply({ embeds: [embed] });
        }

        // HISTORIQUE
        if (interaction.commandName === 'historique') {
            await interaction.deferReply();

            const nombre = interaction.options.getInteger('nombre') || 10;

            const resultat = await db.query(`
                SELECT * FROM events
                ORDER BY id DESC
                LIMIT $1
            `, [nombre]);

            const embed = new EmbedBuilder()
                .setTitle('📚 Historique des incidents')
                .setColor(0x5865F2)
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

                    const [symbole, texte] = types[evenement.event_type] || ['📢', 'Événement'];

                    embed.addFields({
                        name: `${symbole} ${evenement.service_name}`,
                        value: `**${texte}**\n${evenement.title}\n${new Date(evenement.created_at).toLocaleString('fr-FR')}`
                    });
                }
            }

            return interaction.editReply({ embeds: [embed] });
        }

        // SERVICES
        if (interaction.commandName === 'services') {
            const embed = new EmbedBuilder()
                .setTitle('🌐 Services surveillés')
                .setColor(0x3498DB);

            for (const service of services.slice(0, 25)) {
                embed.addFields({
                    name: service.name,
                    value: service.url && service.type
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
            content: '❌ Une erreur est survenue.',
            ephemeral: true
        };

        if (interaction.deferred || interaction.replied) {
            await interaction.followUp(reponse).catch(() => {});
        } else {
            await interaction.reply(reponse).catch(() => {});
        }
    }
});

// ERREURS
client.on('error', erreur => {
    console.error('Erreur Discord :', erreur);
});

process.on('unhandledRejection', erreur => {
    console.error('Erreur non gérée :', erreur);
});

// CONNEXION
(async () => {
    try {
        await testerConnexion();
        console.log('Base de données chargée !');
        await client.login(TOKEN);
    } catch (erreur) {
        console.error('Erreur démarrage :', erreur.message);
        process.exit(1);
    }
})();
