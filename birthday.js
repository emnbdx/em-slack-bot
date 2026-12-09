const { WebClient } = require('@slack/web-api')
const fs = require('fs').promises
const path = require('path')
const dayjs = require('dayjs')
const customParseFormat = require('dayjs/plugin/customParseFormat')
const OpenAI = require('openai')

dayjs.extend(customParseFormat)

class BirthdayManager {
    constructor(client) {
        this.client = client
        this.openai = process.env.OPENAI_API_KEY ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY }) : null
        this.model = process.env.OPENAI_MODEL || 'gpt-6-luna'
        this.dataFile = path.join(__dirname, 'data', 'birthday.csv')
    }

    parseCSVLine(line) {
        const columns = []
        let current = ''
        let inQuotes = false

        for (let i = 0; i < line.length; i++) {
            const char = line[i]
            
            if (char === '"') {
                inQuotes = !inQuotes
            } else if (char === ',' && !inQuotes) {
                columns.push(current)
                current = ''
            } else {
                current += char
            }
        }
        columns.push(current)

        return columns.map(col => col.replace(/^"|"$/g, ''))
    }

    parseCSV(csvData) {
        const lines = csvData.split('\n').filter(line => line.trim())
        const birthdays = []

        for (let i = 1; i < lines.length; i++) {
            const line = lines[i]
            const columns = this.parseCSVLine(line)
            
            if (columns.length >= 3) {
                const id = columns[0].trim()
                const nom = columns[1].trim()
                const dateStr = columns[2].trim()
                
                if (id && nom && dateStr) {
                    try {
                        var date = dayjs(dateStr, 'DD/MM/YYYY', true)
                        date = date.isValid() ? date.toDate() : null

                        if (date) {
                            birthdays.push({ id, nom, date })
                        }
                    } catch (e) {
                        console.error(`Erreur parsing date pour ${nom}: ${dateStr}`, e)
                    }
                }
            }
        }

        return birthdays
    }

    async loadBirthdays() {
        try {
            const csvData = await fs.readFile(this.dataFile, 'utf8')
            return this.parseCSV(csvData)
        } catch (error) {
            if (error.code === 'ENOENT') {
                console.error(`Fichier ${this.dataFile} non trouvé`)
                return []
            }
            console.error('Erreur lors du chargement des anniversaires:', error)
            return []
        }
    }

    getTodayBirthdays(birthdays) {
        const today = dayjs()

        return birthdays.filter(birthday => {
            const birthdayDate = dayjs(birthday.date)
            return birthdayDate.month() === today.month() && birthdayDate.date() === today.date()
        })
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

    async checkAndSendBirthdays() {
        try {
            const channelId = process.env.SLACK_BIRTHDAY_CHAN
            if (!channelId) {
                console.error('SLACK_BIRTHDAY_CHAN non configuré dans .env')
                return
            }

            const birthdays = await this.loadBirthdays()
            const todayBirthdays = this.getTodayBirthdays(birthdays)

            if (todayBirthdays.length === 0) {
                console.log('Aucun anniversaire aujourd\'hui')
                return
            }

            const message = await this.generateBirthdayMessage(todayBirthdays)

            await this.client.chat.postMessage({
                channel: channelId,
                text: message
            })

            console.log(`Anniversaires envoyés pour ${todayBirthdays.length} personne(s)`)
        } catch (error) {
            console.error('Erreur lors de la vérification des anniversaires:', error)
        }
    }
}

module.exports = BirthdayManager

