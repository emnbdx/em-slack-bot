const { WebClient } = require('@slack/web-api')

class CagnotteManager {
    constructor(client) {
        this.client = client
        this.excluded = {}
        this.members = {}
    }

    async createCagnotte(command) {
        let result

        try {
            result = await this.client.conversations.create({
                name: command.text,
                is_private: true
            });
        } catch (e) {
            throw new Error(`Erreur lors de la création du canal -> ${e.data.error} pour en savoir plus sur cette erreur : https://api.slack.com/methods/conversations.create#errors`)
        }

        await this.client.conversations.invite({
            channel: result.channel.id,
            users: command.user_id
        });

        this.excluded = {}

        const output = [{
                "type": "input",
                "block_id": result.channel.id,
                "element": {
                    "type": "multi_users_select",
                    "placeholder": {
                        "type": "plain_text",
                        "text": "Select users",
                        "emoji": true
                    },
                    "action_id": "exclude_user"
                },
                "label": {
                    "type": "plain_text",
                    "text": "Choisit les utilisateurs à exclure 🙅",
                    "emoji": true
                }
            },
            {
                "type": "actions",
                "elements": [{
                    "type": "button",
                    "text": {
                        "type": "plain_text",
                        "text": "Valider",
                        "emoji": true
                    },
                    "value": `${command.user_id}_${result.channel.id}`,
                    "action_id": "validate"
                }]
            }
        ]

        await this.client.chat.postEphemeral({
            channel: result.channel.id,
            user: command.user_id,
            blocks: output
        })
    }

    async handleExcludeUser(action) {
        this.excluded[action.block_id] = action.selected_users
    }

    async handleValidate(action) {
        const [userId, channelId] = action.value.split('_')

        try {
            await this.client.chat.postEphemeral({
                channel: channelId,
                user: userId,
                text: "Je récupère la liste des membres ⏳"
            })

            this.members[channelId] = await this.collectInvitableMembers(channelId)
            const names = Object.values(this.members[channelId]).sort((a, b) => a.localeCompare(b, 'fr'))

            if (names.length === 0) {
                await this.client.chat.postEphemeral({
                    channel: channelId,
                    user: userId,
                    text: "Personne à inviter."
                })
                return
            }

            await this.client.chat.postEphemeral({
                channel: channelId,
                user: userId,
                blocks: this.confirmationBlocks(channelId, names)
            })
        } catch (error) {
            await this.postError(channelId, userId, error)
        }
    }

    async collectInvitableMembers(channelId) {
        const generalName = (process.env.SLACK_GENERAL_CHAN || '').replace(/^#/, '').trim()
        if (!generalName) {
            throw new Error('SLACK_GENERAL_CHAN est vide')
        }

        const general = await this.findPublicChannel(generalName)
        if (!general) {
            throw new Error(`Canal « ${generalName} » introuvable`)
        }

        const generalMemberIds = await this.listMemberIds(general.id)
        const exclude = await this.listMemberIds(channelId)

        for (const id of (process.env.STATIC_EXCLUDE || '').split(',')) {
            const trimmed = id.trim()
            if (trimmed) exclude.add(trimmed)
        }
        for (const id of this.excluded[channelId] || []) {
            exclude.add(id)
        }

        const members = {}
        for await (const page of this.client.paginate('users.list', { limit: 200 })) {
            for (const user of page.members) {
                if (!generalMemberIds.has(user.id) || exclude.has(user.id)) continue
                if (user.deleted || user.is_bot) continue
                members[user.id] = user.real_name || user.name
            }
        }

        return members
    }

    async findPublicChannel(name) {
        for await (const page of this.client.paginate('conversations.list', {
            types: 'public_channel',
            exclude_archived: true,
            limit: 200
        })) {
            const channel = page.channels.find((candidate) => candidate.name === name)
            if (channel) return channel
        }
        return null
    }

    async listMemberIds(channel) {
        const ids = new Set()
        for await (const page of this.client.paginate('conversations.members', {
            channel,
            limit: 200
        })) {
            for (const id of page.members) ids.add(id)
        }
        return ids
    }

    confirmationBlocks(channelId, names) {
        const chunks = []
        let chunk = `Je vais inviter ${names.length} personnes :`
        let included = 0

        for (const name of names) {
            const line = `\n• ${name}`
            if (chunk.length + line.length > 2900) {
                if (chunks.length >= 44) break
                chunks.push(chunk)
                chunk = `• ${name}`
            } else {
                chunk += line
            }
            included++
        }
        if (chunk) chunks.push(chunk)

        const hidden = names.length - included
        if (hidden > 0) {
            const note = `\n… et ${hidden} autres`
            const last = chunks[chunks.length - 1]
            if (last.length + note.length <= 2900) chunks[chunks.length - 1] = last + note
            else chunks.push(note.trim())
        }

        const blocks = chunks.map((text) => ({
            type: 'section',
            text: { type: 'mrkdwn', text }
        }))

        blocks.push({
            type: 'actions',
            elements: [{
                type: 'button',
                text: {
                    type: 'plain_text',
                    text: "C'est ok 🚀",
                    emoji: true
                },
                value: channelId,
                action_id: 'invite'
            }]
        })

        return blocks
    }

    async handleInvite(action, body) {
        const channelId = action.value
        const userId = body?.user?.id
        const ids = Object.keys(this.members[channelId] || {})

        if (ids.length === 0) {
            if (userId) {
                await this.client.chat.postEphemeral({
                    channel: channelId,
                    user: userId,
                    text: "La liste des membres a expiré. Relance la validation."
                })
            }
            return
        }

        let invited = 0
        try {
            for (let i = 0; i < ids.length; i += 100) {
                const batch = ids.slice(i, i + 100)
                await this.client.conversations.invite({
                    channel: channelId,
                    users: batch.join(',')
                })
                invited += batch.length
            }

            if (userId) {
                await this.client.chat.postEphemeral({
                    channel: channelId,
                    user: userId,
                    text: `✅ ${invited} personnes invitées`
                })
            }
        } catch (error) {
            if (!userId) return
            const detail = this.slackErrorDetail(error)
            const text = invited
                ? `❌ Erreur après ${invited} invitations : ${detail}`
                : `❌ Erreur : ${detail}`
            await this.client.chat.postEphemeral({
                channel: channelId,
                user: userId,
                text
            })
        }
    }

    slackErrorDetail(error) {
        const detail = error?.data?.error || error.message || 'erreur inconnue'
        if (!error?.data?.needed) return detail
        return `${detail} — droit manquant : ${error.data.needed}`
    }

    async postError(channelId, userId, error) {
        await this.client.chat.postEphemeral({
            channel: channelId,
            user: userId,
            text: `❌ Erreur : ${this.slackErrorDetail(error)}`
        })
    }
}

module.exports = CagnotteManager