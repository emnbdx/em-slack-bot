const fs = require('fs').promises
const path = require('path')
const dayjs = require('dayjs')
const customParseFormat = require('dayjs/plugin/customParseFormat')
const OpenAI = require('openai')
const { toFile } = require('openai')

dayjs.extend(customParseFormat)

const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre']

function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function envAdminIds() {
    return (process.env.ADMINS_USER_ID || '').split(',').map(id => id.trim()).filter(Boolean)
}

function dataDir() {
    return path.join(__dirname, 'data')
}

function storePath() {
    return path.join(dataDir(), 'birthdays.json')
}

function parseCsv(text) {
    const rows = []
    let row = []
    let cell = ''
    let inQuotes = false

    for (let i = 0; i < text.length; i++) {
        const char = text[i]
        if (inQuotes) {
            if (char === '"') {
                if (text[i + 1] === '"') {
                    cell += '"'
                    i++
                } else {
                    inQuotes = false
                }
            } else {
                cell += char
            }
        } else if (char === '"') {
            inQuotes = true
        } else if (char === ',') {
            row.push(cell)
            cell = ''
        } else if (char === '\n') {
            row.push(cell)
            rows.push(row)
            row = []
            cell = ''
        } else if (char !== '\r') {
            cell += char
        }
    }

    if (cell.length || row.length) {
        row.push(cell)
        rows.push(row)
    }

    return rows
}

const MONTH_INDEX = Object.fromEntries(MONTHS.map((name, index) => [name, index]))

function isoDate(value) {
    const trimmed = String(value || '').trim()
    const parsed = dayjs(trimmed, 'DD/MM/YYYY', true)
    if (parsed.isValid()) return parsed.format('YYYY-MM-DD')
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed) && (dayjs(trimmed, 'YYYY-MM-DD', true).isValid() || /02-29$/.test(trimmed))) return trimmed
    if (/^29\/02\/\d{4}$/.test(trimmed)) return trimmed.slice(6) + '-02-29'
    const prose = trimmed.toLowerCase().replace(/^1er\s+/, '1 ')
    const match = /^(\d{1,2})\s+([a-zéû]+)$/.exec(prose)
    if (!match || MONTH_INDEX[match[2]] === undefined) return null
    const day = Number(match[1])
    const month = MONTH_INDEX[match[2]]
    if (day < 1 || day > 31) return null
    return '2000-' + String(month + 1).padStart(2, '0') + '-' + String(day).padStart(2, '0')
}

function pickerDate(iso) {
    if (dayjs(iso, 'YYYY-MM-DD', true).isValid()) return iso
    if (/^\d{4}-02-29$/.test(iso)) return '2000-02-29'
    return null
}

function peopleFromCsv(text) {
    const rows = parseCsv(text).filter(row => row.some(cell => cell.trim()))
    const people = []
    const seen = new Set()
    let skipped = 0

    for (const row of rows.slice(1)) {
        const userId = (row[0] || '').trim()
        const name = (row[1] || '').trim()
        const date = isoDate(row[2] || '')
        if (!userId || seen.has(userId)) {
            if (userId || name || (row[2] || '').trim()) skipped++
            continue
        }
        if (!date && (row[2] || '').trim()) skipped++
        seen.add(userId)
        people.push({ userId, name: name || userId, date: date || null, updatedBy: null, updatedAt: null })
    }

    return { people, skipped }
}

function emptyStore() {
    return { admins: [], people: [] }
}

function normalizeStore(raw) {
    const admins = Array.isArray(raw && raw.admins) ? raw.admins : []
    const people = []
    const seen = new Set()

    for (const person of (raw && raw.people) || []) {
        const userId = person && String(person.userId || '').trim()
        const date = person && person.date ? isoDate(person.date) : null
        if (!userId || seen.has(userId)) continue
        seen.add(userId)
        const next = {
            userId,
            name: person.name || userId,
            date: date || null,
            updatedBy: person.updatedBy || null,
            updatedAt: person.updatedAt || null
        }
        if (person.partyPhoto) next.partyPhoto = true
        people.push(next)
    }

    return {
        admins: [...new Set(admins.map(id => String(id).trim()).filter(Boolean))],
        people
    }
}

function isAdmin(userId, store) {
    return envAdminIds().includes(userId) || (store.admins || []).includes(userId)
}

function isInactive(userId, members) {
    if (!members || members.size === 0) return false
    const member = members.get(userId)
    return !member || member.deleted
}

function personLabel(person, members) {
    const known = members && members.get(person.userId)
    const name = person.name || (known && known.name) || person.userId
    const bits = [name + (isInactive(person.userId, members) ? ' (désactivé)' : '')]
    if (person.date) bits.push(formatDay(person.date))
    return bits.join(' · ')
}

function fold(text) {
    return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
}

function optionText(person, members) {
    const text = personLabel(person, members).replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim()
    const clipped = Array.from(text || person.userId).slice(0, 75).join('').replace(/[\uD800-\uDBFF]$/, '')
    return clipped || String(person.userId).slice(0, 75)
}

function matchPeople(people, members, query) {
    const needle = fold(query || '')
    const filtered = people.filter(person => {
        if (!needle) return true
        const known = members && members.get(person.userId)
        const haystack = fold([person.name, known && known.name, person.userId, personLabel(person, members)].filter(Boolean).join(' '))
        return haystack.includes(needle)
    })
    filtered.sort((a, b) => {
        const rank = person => isInactive(person.userId, members) ? 0 : 1
        return rank(a) - rank(b) || optionText(a, members).localeCompare(optionText(b, members), 'fr')
    })
    const seen = new Set()
    const options = []
    for (const person of filtered) {
        if (seen.has(person.userId)) continue
        seen.add(person.userId)
        options.push({
            text: { type: 'plain_text', text: optionText(person, members) },
            value: person.userId
        })
        if (options.length === 100) break
    }
    return options
}

function dateParts(stored) {
    if (!stored) return null
    if (typeof stored === 'string') {
        const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(stored)
        if (match) return { year: Number(match[1]), month: Number(match[2]) - 1, day: Number(match[3]) }
    }
    const parsed = dayjs(stored)
    return { year: parsed.year(), month: parsed.month(), day: parsed.date() }
}

function celebratesOn(stored, today) {
    const birthday = dateParts(stored)
    if (!birthday) return false
    if (birthday.month === today.month() && birthday.day === today.date()) return true
    return birthday.month === 1 && birthday.day === 29 && today.month() === 1 && today.date() === 28 && !isLeapYear(today.year())
}

function celebrationParts(stored, year) {
    const birthday = dateParts(stored)
    if (!birthday) return null
    let day = birthday.day
    if (birthday.month === 1 && day === 29 && !isLeapYear(year)) day = 28
    return { month: birthday.month, day }
}

function nextOccurrence(stored, today) {
    const start = today.startOf('day')
    const thisYear = celebrationParts(stored, start.year())
    if (!thisYear) return start.add(100, 'year')
    let next = dayjs(new Date(start.year(), thisYear.month, thisYear.day)).startOf('day')
    if (next.isBefore(start)) {
        const following = celebrationParts(stored, start.year() + 1)
        next = dayjs(new Date(start.year() + 1, following.month, following.day)).startOf('day')
    }
    return next
}

function formatDay(stored) {
    const birthday = dateParts(stored)
    if (!birthday) return 'date inconnue'
    const label = birthday.day + ' ' + MONTHS[birthday.month]
    if (birthday.month === 1 && birthday.day === 29) return label + ' (fêté le 28)'
    return label
}

function plain(text) {
    return { type: 'plain_text', text, emoji: true }
}

function section(text) {
    return { type: 'section', text: { type: 'mrkdwn', text } }
}

function chunkLines(lines) {
    const blocks = []
    let buffer = []
    let length = 0

    for (const line of lines) {
        if (buffer.length && length + line.length + 1 > 2800) {
            blocks.push(section(buffer.join('\n')))
            buffer = []
            length = 0
        }
        buffer.push(line)
        length += line.length + 1
    }

    if (buffer.length) blocks.push(section(buffer.join('\n')))
    return blocks
}

function button(text, actionId) {
    return { type: 'button', text: plain(text), action_id: actionId }
}

class BirthdayManager {
    constructor(client) {
        this.client = client
        this.openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null
        this.model = process.env.OPENAI_MODEL || 'gpt-6-luna'
        this.imageModel = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.6-flare'
        this.imageQuality = ['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(process.env.OPENAI_IMAGE_QUALITY)
            ? process.env.OPENAI_IMAGE_QUALITY
            : 'low'
        this.writeChain = Promise.resolve()
    }

    async loadStore() {
        const file = storePath()
        try {
            const raw = await fs.readFile(file, 'utf8')
            return normalizeStore(JSON.parse(raw))
        } catch (error) {
            if (error.code !== 'ENOENT') {
                console.error('Anniversaires illisibles:', error.message)
                const broken = emptyStore()
                broken.broken = true
                return broken
            }
        }

        const csvFile = path.join(dataDir(), 'birthday.csv')
        try {
            const text = await fs.readFile(csvFile, 'utf8')
            const imported = peopleFromCsv(text)
            const store = { admins: [], people: imported.people }
            if (imported.skipped) console.log(imported.skipped + ' date(s) illisible(s), personne conservée sans date')
            await this.saveStore(store)
            console.log(store.people.length + ' anniversaire(s) importé(s)')
            return store
        } catch (error) {
            if (error.code !== 'ENOENT') console.error('Import des anniversaires impossible:', error.message)
        }

        return emptyStore()
    }

    async saveStore(store) {
        if (store.broken) throw new Error('Fichier des anniversaires illisible')
        const file = storePath()
        const next = normalizeStore(store)
        await fs.mkdir(path.dirname(file), { recursive: true })
        const tmp = file + '.tmp'
        await fs.writeFile(tmp, JSON.stringify(next, null, 2))
        await fs.rename(tmp, file)
        return next
    }

    async updateStore(mutator) {
        const run = this.writeChain.then(async () => {
            const store = await this.loadStore()
            if (store.broken) throw new Error('Fichier des anniversaires illisible')
            const next = await mutator(store)
            return this.saveStore(next)
        })
        this.writeChain = run.then(() => {}, () => {})
        return run
    }

    async loadBirthdays() {
        const store = await this.loadStore()
        return store.people.filter(person => person.date).map(person => ({
            id: person.userId,
            nom: person.name || person.userId,
            date: dayjs(person.date).toDate(),
            partyPhoto: Boolean(person.partyPhoto)
        }))
    }

    getTodayBirthdays(birthdays, today = dayjs()) {
        return birthdays.filter(birthday => celebratesOn(birthday.date, today))
    }

    async generateBirthdayMessage(birthdays) {
        const birthdaysList = Array.isArray(birthdays) ? birthdays : [birthdays]
        const ids = birthdaysList.map(b => b.id)
        const mentions = ids.map(id => `<@${id}>`).join(', ')

        if (!this.openai) {
            if (birthdaysList.length === 1) {
                return `🎉 Joyeux anniversaire ${mentions} ! :birthday::gift::confetti_ball:`
            } else {
                return `🎉 Joyeux anniversaire à ${mentions} ! :birthday::gift::confetti_ball:`
            }
        }

        try {
            const prompt = birthdaysList.length === 1
                ? `Génère un message d'anniversaire original et sympa pour ${mentions}.`
                : `Génère un message d'anniversaire original et sympa pour ${birthdaysList.length} personnes : ${mentions}. Le message doit mentionner toutes les personnes.`

            const instructions = [
                "Tu écris des messages d'anniversaire pour Slack.",
                "Contraintes:",
                "- Une seule phrase courte (max ~40 mots).",
                "- Ton chaleureux, fun, naturel, pas guindé.",
                "- Inclure 1 à 3 emojis adaptés.",
                "- Toujours inclure EXACTEMENT tous les @mentions fournies, sans en inventer ni en oublier.",
                "- Pas de liste à puces, pas de retour ligne, pas de guillemets.",
                "- Aucun marqueur typique d'un texte généré : pas de tiret long (—), pas de point-virgule en cascade, pas de formule creuse type « n'oublie pas que ».",
                "- Varier le style d'un message à l'autre (éviter les clichés type 'joyeux anniv' seuls).",
                "Si plusieurs personnes: le message doit rester une phrase fluide et collective."
            ].join("\n")

            const response = await this.openai.responses.create({
                model: this.model,
                instructions,
                input: prompt,
                reasoning: { effort: "none" }
            })

            const text = (response.output_text || '').trim()
            if (!text) {
                throw new Error(`Réponse vide du modèle ${this.model}`)
            }

            return text
        } catch (error) {
            console.error('Erreur lors de la génération du message OpenAI:', error)
            if (birthdaysList.length === 1) {
                return `🎉 Joyeux anniversaire ${mentions} ! :birthday::gift::confetti_ball:`
            } else {
                return `🎉 Joyeux anniversaire à ${mentions} ! :birthday::gift::confetti_ball:`
            }
        }
    }

    async postBirthdayPortrait(channelId, threadTs, birthday) {
        try {
            const image = await this.birthdayPortrait(birthday.id)
            const upload = {
                channel_id: channelId,
                file: image,
                filename: 'anniversaire.png',
                title: 'Anniversaire',
                alt_txt: ('Photo d’anniversaire de ' + (birthday.nom || birthday.id)).slice(0, 1000),
                initial_comment: `🎂 <@${birthday.id}>`
            }
            if (threadTs) upload.thread_ts = threadTs
            await this.client.files.uploadV2(upload)
            console.log('Photo d’anniversaire postée pour ' + birthday.id)
        } catch (error) {
            console.error('Photo d’anniversaire impossible pour ' + birthday.id + ':', error.message)
        }
    }

    async birthdayPortrait(userId) {
        if (!this.openai) throw new Error('OPENAI_API_KEY manquante')
        const photo = await this.profileImage(userId)
        const response = await this.openai.images.edit({
            model: this.imageModel,
            quality: this.imageQuality,
            image: await toFile(photo.buffer, photo.filename, { type: photo.type }),
            size: '1024x1024',
            output_format: 'png',
            prompt: [
                'Edit this photo into a birthday portrait of the same person.',
                'Keep the same face, age, identity, hairstyle, and expression. Do not replace them with someone else.',
                'Add a colorful pointed party hat, paper streamers, and confetti around them.',
                'Keep it a photograph, festive and warm.',
                'Do not add text, logos, watermarks, or extra people.'
            ].join(' ')
        }, { timeout: 120000 })
        const encoded = response.data && response.data[0] && response.data[0].b64_json
        if (!encoded) throw new Error('image vide')
        return Buffer.from(encoded, 'base64')
    }

    async profileImage(userId) {
        const info = await this.client.users.info({ user: userId })
        const profile = (info.user && info.user.profile) || {}
        const url = profile.image_512 || profile.image_192
        if (!url) throw new Error('pas de photo')
        let response = await fetch(url, { signal: AbortSignal.timeout(15000) })
        if ((response.status === 401 || response.status === 403) && this.client.token) {
            response = await fetch(url, {
                headers: { Authorization: 'Bearer ' + this.client.token },
                signal: AbortSignal.timeout(15000)
            })
        }
        if (!response.ok) throw new Error('photo HTTP ' + response.status)
        const buffer = Buffer.from(await response.arrayBuffer())
        if (!buffer.length || buffer.length > 8 * 1024 * 1024) throw new Error('photo inutilisable')
        const type = (response.headers.get('content-type') || 'image/jpeg').split(';')[0].trim().toLowerCase()
        const known = { 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/jpg': 'jpg' }
        const ext = known[type]
        if (!ext) throw new Error('format de photo non supporté')
        return { buffer, type: ext === 'jpg' ? 'image/jpeg' : type, filename: 'profil.' + ext }
    }

    async checkAndSendBirthdays() {
        try {
            const channelId = process.env.SLACK_BIRTHDAY_CHAN
            if (!channelId) {
                console.error('SLACK_BIRTHDAY_CHAN non configuré dans .env')
                return
            }

            const birthdays = await this.loadBirthdays()
            const todayBirthdays = this.getTodayBirthdays(birthdays)
            const members = await this.members()
            const activeBirthdays = todayBirthdays.filter(birthday => !isInactive(birthday.id, members))
            const skipped = todayBirthdays.length - activeBirthdays.length

            if (skipped) console.log(skipped + ' anniversaire(s) ignoré(s), compte désactivé')
            if (activeBirthdays.length === 0) {
                console.log('Aucun anniversaire à poster')
                return
            }

            const message = await this.generateBirthdayMessage(activeBirthdays)

            const posted = await this.client.chat.postMessage({
                channel: channelId,
                text: message
            })

            console.log(`Anniversaires envoyés pour ${activeBirthdays.length} personne(s)`)
            for (const birthday of activeBirthdays.filter(item => item.partyPhoto)) {
                await this.postBirthdayPortrait(channelId, posted && posted.ts, birthday)
            }
        } catch (error) {
            console.error('Erreur lors de la vérification des anniversaires:', error)
        }
    }

    async homePayload(userId, today = dayjs()) {
        const store = await this.loadStore()
        const members = await this.members()
        const lines = [...store.people]
            .sort((a, b) => nextOccurrence(a.date, today).valueOf() - nextOccurrence(b.date, today).valueOf() || a.userId.localeCompare(b.userId))
            .map(person => '• ' + formatDay(person.date) + ' : ' + (isInactive(person.userId, members) ? (person.name || person.userId) + ' (désactivé)' : '<@' + person.userId + '>') + (person.partyPhoto ? ' · photo' : ''))

        const blocks = [section(lines.length ? '*' + lines.length + ' anniversaire' + (lines.length > 1 ? 's' : '') + '*' : '*Anniversaires*')]
        if (store.broken) blocks.push(section('Le fichier des anniversaires est illisible.'))
        else if (lines.length) blocks.push(...chunkLines(lines))
        else blocks.push(section('Aucun anniversaire enregistré.'))

        if (isAdmin(userId, store)) {
            blocks.push({
                type: 'actions',
                elements: [
                    { ...button('Ajouter', 'anniv_add'), style: 'primary' },
                    button('Modifier', 'anniv_edit'),
                    button('Supprimer', 'anniv_delete'),
                    button('Admins', 'anniv_admins')
                ]
            })
        } else {
            blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Liste en lecture seule.' }] })
        }

        return { response_type: 'ephemeral', text: 'Anniversaires', blocks }
    }

    async handleAction(actionId, body, client) {
        const userId = body.user.id
        const store = await this.loadStore()
        if (!isAdmin(userId, store)) {
            if (body.channel && body.user) {
                await client.chat.postEphemeral({
                    channel: body.channel.id,
                    user: body.user.id,
                    text: 'Réservé aux admins.'
                })
            }
            return
        }

        if (actionId === 'anniv_edit_user') {
            await this.prefillEditDate(body, client, store)
            return
        }

        if (actionId === 'anniv_person_filter') {
            await this.refreshPersonPicker(body, client, store)
            return
        }

        if (actionId === 'anniv_admin_remove') {
            await this.removeAdminFromModal(userId, body, client)
            return
        }

        const responseUrl = body.response_url || ''
        const members = await this.members()
        const view = actionId === 'anniv_admins'
            ? await this.adminsView(store, responseUrl, members)
            : this.formView(actionId, responseUrl, store, members)
        await client.views.open({ trigger_id: body.trigger_id, view })
    }

    formView(actionId, responseUrl, store, members, selectedUserId, selectedDate, query, partyPhoto) {
        const titles = { anniv_add: 'Ajouter', anniv_edit: 'Modifier', anniv_delete: 'Supprimer' }
        const submits = { anniv_add: 'Enregistrer', anniv_edit: 'Enregistrer', anniv_delete: 'Supprimer' }
        let userElement
        if (actionId === 'anniv_add') {
            userElement = {
                type: 'users_select',
                action_id: 'user',
                placeholder: plain('Choisir quelqu’un')
            }
            if (selectedUserId) userElement.initial_user = selectedUserId
        } else {
            const options = matchPeople((store && store.people) || [], members, query || '')
            const choices = options.length
                ? options
                : [{ text: { type: 'plain_text', text: 'Aucun résultat' }, value: '_' }]
            userElement = {
                type: 'static_select',
                action_id: actionId === 'anniv_edit' ? 'anniv_edit_user' : 'anniv_delete_user',
                placeholder: plain('Choisir'),
                options: choices
            }
            const current = choices.find(option => option.value === selectedUserId)
            if (current) userElement.initial_option = current
        }

        const blocks = []
        if (actionId !== 'anniv_add') {
            const filter = {
                type: 'plain_text_input',
                action_id: 'anniv_person_filter',
                placeholder: plain('Nom, puis Entrée'),
                dispatch_action_config: { trigger_actions_on: ['on_enter_pressed'] }
            }
            if (query) filter.initial_value = String(query).slice(0, 150)
            blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '100 personnes maximum. Pour les autres, écris un nom dans Filtrer et appuie sur Entrée. Les comptes désactivés sont en tête.' }] })
            blocks.push({
                type: 'input',
                block_id: 'filter',
                optional: true,
                dispatch_action: true,
                label: plain('Filtrer'),
                element: filter
            })
        }
        blocks.push({
            type: 'input',
            block_id: 'user',
            label: plain('Personne'),
            element: userElement
        })
        if (actionId === 'anniv_edit') blocks[blocks.length - 1].dispatch_action = true

        if (actionId !== 'anniv_delete') {
            const choice = {
                text: plain('Activer'),
                description: { type: 'mrkdwn', text: 'Chapeau pointu et cotillons, postés le jour J' },
                value: 'on'
            }
            const photo = {
                type: 'checkboxes',
                action_id: 'party_photo',
                options: [choice]
            }
            if (partyPhoto) photo.initial_options = [choice]
            blocks.push({
                type: 'input',
                block_id: 'party_photo',
                optional: true,
                label: plain('Photo d’anniversaire'),
                element: photo
            })
            const dateElement = { type: 'datepicker', action_id: 'date', placeholder: plain('Choisir une date') }
            if (selectedDate) dateElement.initial_date = selectedDate
            blocks.push({
                type: 'input',
                block_id: 'date',
                label: plain('Date de naissance'),
                element: dateElement
            })
        }

        return {
            type: 'modal',
            callback_id: actionId,
            private_metadata: JSON.stringify({
                response_url: responseUrl,
                ...(actionId !== 'anniv_delete' && selectedDate ? { date: selectedDate } : {})
            }),
            title: plain(titles[actionId]),
            submit: plain(submits[actionId]),
            close: plain('Annuler'),
            blocks
        }
    }

    async adminsView(store, responseUrl, members) {
        const permanent = envAdminIds()
        const extras = store.admins.filter(id => !permanent.includes(id))
        const blocks = []
        const adminLine = id => isInactive(id, members)
            ? ((members.get(id) && members.get(id).name) || id) + ' (désactivé)'
            : '<@' + id + '>'

        blocks.push(section(permanent.length
            ? '*Permanents*\n' + permanent.map(id => '• ' + adminLine(id)).join('\n') + '\n_Définis dans ADMINS_USER_ID. Un compte désactivé se retire dans cette variable._'
            : '*Permanents*\nAucun. Renseigne ADMINS_USER_ID pour en garder au moins un.'))

        if (extras.length) {
            blocks.push(section('*Ajoutés depuis Slack*'))
            for (const id of extras) {
                blocks.push({
                    type: 'section',
                    block_id: 'admin_' + id,
                    text: { type: 'mrkdwn', text: adminLine(id) },
                    accessory: {
                        type: 'button',
                        text: plain('Retirer'),
                        action_id: 'anniv_admin_remove',
                        value: id,
                        confirm: {
                            title: plain('Retirer cet admin'),
                            text: { type: 'mrkdwn', text: 'Il ne pourra plus modifier les anniversaires.' },
                            confirm: plain('Retirer'),
                            deny: plain('Annuler')
                        }
                    }
                })
            }
        } else {
            blocks.push(section('*Ajoutés depuis Slack*\nAucun.'))
        }

        blocks.push({
            type: 'input',
            block_id: 'add_admin',
            optional: true,
            label: plain('Ajouter'),
            element: { type: 'users_select', action_id: 'add_admin', placeholder: plain('Choisir quelqu’un') }
        })

        return {
            type: 'modal',
            callback_id: 'anniv_admins',
            private_metadata: JSON.stringify({ response_url: responseUrl }),
            title: plain('Admins'),
            submit: plain('Enregistrer'),
            close: plain('Annuler'),
            blocks
        }
    }

    async labelFor(userId) {
        if (!this.client) return userId
        try {
            const info = await this.client.users.info({ user: userId })
            const name = info.user.profile.real_name || info.user.real_name || info.user.name
            return (name || userId).slice(0, 75)
        } catch (error) {
            return userId
        }
    }

    async refreshPersonPicker(body, client, store) {
        const action = body.actions && body.actions[0]
        const query = action && typeof action.value === 'string' ? action.value : ''
        const metadata = viewMetadata(body.view && body.view.private_metadata)
        const values = (body.view && body.view.state && body.view.state.values) || {}
        const view = this.formView(
            body.view.callback_id,
            metadata.response_url || '',
            store,
            this.memberCache || new Map(),
            selectedUser(values),
            selectedDate(values) || metadata.date,
            query,
            selectedPartyPhoto(values)
        )
        await client.views.update({ view_id: body.view.id, hash: body.view.hash, view })
    }

    async prefillEditDate(body, client, store) {
        const action = body.actions && body.actions[0]
        const selected = action && (action.selected_user || (action.selected_option && action.selected_option.value))
        const metadata = body.view && body.view.private_metadata
        const responseUrl = metadata ? (JSON.parse(metadata).response_url || '') : ''
        const values = (body.view && body.view.state && body.view.state.values) || {}
        const query = (values.filter && values.filter.anniv_person_filter && values.filter.anniv_person_filter.value) || ''
        const person = store.people.find(item => item.userId === selected)
        const view = this.formView('anniv_edit', responseUrl, store, this.memberCache || new Map(), selected, person ? pickerDate(person.date) : undefined, query, Boolean(person && person.partyPhoto))
        await client.views.update({ view_id: body.view.id, hash: body.view.hash, view })
    }

    async members() {
        if (!this.client) return new Map()
        if (this.memberCache && Date.now() - this.memberCacheAt < 5 * 60 * 1000) return this.memberCache
        const map = new Map()
        let cursor
        try {
            do {
                const page = await this.client.users.list({ limit: 200, cursor })
                for (const user of page.members || []) {
                    map.set(user.id, {
                        deleted: Boolean(user.deleted),
                        name: (user.profile && (user.profile.real_name || user.profile.display_name)) || user.real_name || user.name || user.id
                    })
                }
                cursor = page.response_metadata && page.response_metadata.next_cursor
            } while (cursor)
            this.memberCache = map
            this.memberCacheAt = Date.now()
        } catch (error) {
            console.error('Liste des membres Slack indisponible:', error.message)
            return this.memberCache || new Map()
        }
        return map
    }

    async removeAdminFromModal(actorId, body, client) {
        const target = body.actions && body.actions[0] && body.actions[0].value
        const metadata = body.view && body.view.private_metadata
        const responseUrl = metadata ? (JSON.parse(metadata).response_url || '') : ''
        const error = await this.removeAdmin(actorId, target)
        const store = await this.loadStore()
        const members = await this.members()
        if (body.view) {
            await client.views.update({
                view_id: body.view.id,
                hash: body.view.hash,
                view: await this.adminsView(store, responseUrl, members)
            })
        }
        if (error && responseUrl) {
            await fetch(responseUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ response_type: 'ephemeral', replace_original: false, text: error.remove_admin || error.add_admin })
            })
        } else if (responseUrl) {
            const payload = await this.homePayload(actorId)
            await fetch(responseUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ replace_original: true, text: payload.text, blocks: payload.blocks })
            })
        }
    }

    async removeAdmin(actorId, target) {
        if (!target) return { remove_admin: 'Choisis un admin.' }
        try {
            await this.updateStore(store => {
                if (!isAdmin(actorId, store)) throw new Error('admin')
                if (envAdminIds().includes(target)) {
                    const error = new Error('permanent')
                    throw error
                }
                const remaining = envAdminIds().length + store.admins.filter(id => id !== target).length
                if (remaining < 1) {
                    const error = new Error('last')
                    throw error
                }
                store.admins = store.admins.filter(id => id !== target)
                return store
            })
        } catch (error) {
            if (error.message === 'permanent') return { remove_admin: 'Cet admin est défini dans ADMINS_USER_ID.' }
            if (error.message === 'last') return { remove_admin: 'Il doit rester au moins un admin.' }
            if (error.message === 'admin') return { remove_admin: 'Réservé aux admins.' }
            throw error
        }
        return null
    }

    async handleView({ ack, view, body }) {
        const userId = body.user.id
        let store = await this.loadStore()
        if (!isAdmin(userId, store)) {
            await ack()
            return
        }

        const values = view.state.values
        const metadata = viewMetadata(view.private_metadata)
        const date = selectedDate(values) || metadata.date || null
        let errors = null

        try {
            if (view.callback_id === 'anniv_add') {
                errors = await this.addPerson(userId, selectedUser(values), date, selectedPartyPhoto(values))
            } else if (view.callback_id === 'anniv_edit') {
                errors = await this.editPerson(userId, selectedUser(values), date, selectedPartyPhoto(values))
            } else if (view.callback_id === 'anniv_delete') {
                errors = await this.deletePerson(userId, selectedUser(values))
            } else if (view.callback_id === 'anniv_admins') {
                errors = await this.changeAdmins(userId, values)
            }
        } catch (error) {
            console.error('Erreur formulaire anniversaire:', error)
            errors = { user: 'Enregistrement impossible.' }
        }

        if (errors) {
            await ack({ response_action: 'errors', errors })
            return
        }

        await ack()
        if (metadata.response_url) {
            try {
                const payload = await this.homePayload(userId)
                await fetch(metadata.response_url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ replace_original: true, text: payload.text, blocks: payload.blocks })
                })
            } catch (error) {
                console.error('Liste des anniversaires non rafraîchie:', error.message)
            }
        }
    }

    async addPerson(actorId, userId, date, partyPhoto) {
        if (!userId) return { user: 'Choisis une personne.' }
        if (!date) return { date: 'Choisis une date.' }
        const name = await this.labelFor(userId)
        try {
            await this.updateStore(store => {
                if (!isAdmin(actorId, store)) throw new Error('admin')
                if (store.people.some(person => person.userId === userId)) {
                    const error = new Error('duplicate')
                    error.field = 'user'
                    throw error
                }
                const person = { userId, name, date, updatedBy: actorId, updatedAt: new Date().toISOString() }
                if (partyPhoto) person.partyPhoto = true
                store.people.push(person)
                return store
            })
        } catch (error) {
            if (error.field) return { user: 'Déjà enregistré. Utilise Modifier.' }
            if (error.message === 'admin') return { user: 'Réservé aux admins.' }
            throw error
        }
        return null
    }

    async editPerson(actorId, userId, date, partyPhoto) {
        if (!userId) return { user: 'Choisis une personne.' }
        if (!date) return { date: 'Choisis une date.' }
        try {
            await this.updateStore(store => {
                if (!isAdmin(actorId, store)) throw new Error('admin')
                const person = store.people.find(item => item.userId === userId)
                if (!person) {
                    const error = new Error('missing')
                    error.field = 'user'
                    throw error
                }
                person.date = date
                person.updatedBy = actorId
                person.updatedAt = new Date().toISOString()
                if (partyPhoto) person.partyPhoto = true
                else delete person.partyPhoto
                return store
            })
        } catch (error) {
            if (error.field) return { user: 'Cette personne n’est pas dans la liste.' }
            if (error.message === 'admin') return { user: 'Réservé aux admins.' }
            throw error
        }
        return null
    }

    async deletePerson(actorId, userId) {
        if (!userId) return { user: 'Choisis une personne.' }
        try {
            await this.updateStore(store => {
                if (!isAdmin(actorId, store)) throw new Error('admin')
                if (!store.people.some(person => person.userId === userId)) {
                    const error = new Error('missing')
                    error.field = 'user'
                    throw error
                }
                store.people = store.people.filter(person => person.userId !== userId)
                return store
            })
        } catch (error) {
            if (error.field) return { user: 'Cette personne n’est pas dans la liste.' }
            if (error.message === 'admin') return { user: 'Réservé aux admins.' }
            throw error
        }
        return null
    }

    async changeAdmins(actorId, values) {
        const add = values.add_admin && values.add_admin.add_admin && values.add_admin.add_admin.selected_user
        const remove = values.remove_admin && values.remove_admin.remove_admin && values.remove_admin.remove_admin.selected_option && values.remove_admin.remove_admin.selected_option.value
        if (!add && !remove) return { add_admin: 'Choisis quelqu’un à ajouter.' }

        try {
            await this.updateStore(store => {
                if (!isAdmin(actorId, store)) throw new Error('admin')
                if (add) {
                    if (envAdminIds().includes(add) || store.admins.includes(add)) {
                        const error = new Error('exists')
                        error.field = 'add_admin'
                        throw error
                    }
                    store.admins.push(add)
                }
                if (remove) {
                    if (envAdminIds().includes(remove)) {
                        const error = new Error('permanent')
                        error.field = 'remove_admin'
                        throw error
                    }
                    const remaining = envAdminIds().length + store.admins.filter(id => id !== remove).length
                    if (remaining < 1) {
                        const error = new Error('last')
                        error.field = 'remove_admin'
                        throw error
                    }
                    store.admins = store.admins.filter(id => id !== remove)
                }
                return store
            })
        } catch (error) {
            if (error.field === 'add_admin') return { add_admin: 'Déjà admin.' }
            if (error.message === 'permanent') return { remove_admin: 'Cet admin est défini dans ADMINS_USER_ID.' }
            if (error.message === 'last') return { remove_admin: 'Il doit rester au moins un admin.' }
            if (error.message === 'admin') return { add_admin: 'Réservé aux admins.' }
            throw error
        }
        return null
    }
}

function selectedFrom(element) {
    if (!element) return null
    if (element.selected_user) return element.selected_user
    if (element.selected_option) return element.selected_option.value
    return null
}

function selectedUser(values) {
    const block = values.user || {}
    const userId = selectedFrom(block.user) || selectedFrom(block.anniv_edit_user) || selectedFrom(block.anniv_delete_user)
    return userId && userId !== '_' ? userId : null
}

function selectedPartyPhoto(values) {
    const selected = values.party_photo && values.party_photo.party_photo && values.party_photo.party_photo.selected_options
    return Array.isArray(selected) && selected.some(option => option.value === 'on')
}

function viewMetadata(raw) {
    if (!raw) return {}
    try {
        const parsed = JSON.parse(raw)
        return {
            response_url: parsed.response_url || '',
            date: parsed.date && isoDate(parsed.date)
        }
    } catch (error) {
        return {}
    }
}

function selectedDate(values) {
    const raw = values.date && values.date.date && values.date.date.selected_date
    return raw && isoDate(raw)
}

BirthdayManager.celebratesOn = celebratesOn
BirthdayManager.nextOccurrence = nextOccurrence
BirthdayManager.peopleFromCsv = peopleFromCsv
BirthdayManager.isAdmin = isAdmin
BirthdayManager.isInactive = isInactive
BirthdayManager.matchPeople = matchPeople

module.exports = BirthdayManager
