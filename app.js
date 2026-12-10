const { App } = require("@slack/bolt")
const { WebClient } = require('@slack/web-api')
const cron = require('node-cron')
const CagnotteManager = require('./cagnotte')
const AperallManager = require('./aperall')
const BirthdayManager = require('./birthday')
require("dotenv").config()

const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    signingSecret: process.env.SLACK_SIGNING_SECRET
})
const client = new WebClient(process.env.SLACK_BOT_TOKEN)

const cagnotteManager = new CagnotteManager(client)
const aperallManager = new AperallManager(client)
const birthdayManager = new BirthdayManager(client)

app.command("/cagnotte", async({ command, ack, respond }) => {
    await ack()

    try {
        await cagnotteManager.createCagnotte(command)
    } catch (e) {
        await respond({ text: `❌ Erreur : ${e.message}`, response_type: 'ephemeral' })
    }
});

app.action('exclude_user', async({ action, ack, say }) => {
    await ack()
    await cagnotteManager.handleExcludeUser(action)
});

app.action('validate', async({ action, ack, say }) => {
    await ack()
    await cagnotteManager.handleValidate(action)
});

app.action('invite', async({ action, body, ack }) => {
    await ack()
    await cagnotteManager.handleInvite(action, body)
});

app.command("/aperall", async({ command, ack, respond }) => {
    await ack()

    try {
        const response = await aperallManager.handleAperallCommand(command)
        await respond({ text: response, response_type: 'in_channel' })
    } catch (e) {
        await respond({ text: `❌ Erreur : ${e.message}`, response_type: 'ephemeral' })
    }
});

app.command("/anniv", async ({ command, ack, respond }) => {
    await ack()

    try {
        const payload = await birthdayManager.homePayload(command.user_id)
        await respond(payload)
    } catch (e) {
        await respond({ text: `❌ Erreur : ${e.message}`, response_type: 'ephemeral' })
    }
});

for (const actionId of ["anniv_add", "anniv_edit", "anniv_delete", "anniv_admins", "anniv_edit_user", "anniv_admin_remove"]) {
    app.action(actionId, async ({ body, ack, client }) => {
        await ack()
        try {
            await birthdayManager.handleAction(actionId, body, client)
        } catch (e) {
            console.error("Erreur action anniversaire:", e)
        }
    })
}

for (const callbackId of ["anniv_add", "anniv_edit", "anniv_delete", "anniv_admins"]) {
    app.view(callbackId, async (ctx) => {
        await birthdayManager.handleView(ctx)
    })
}

for (const actionId of ["anniv_edit_user", "anniv_delete_user"]) {
    app.options(actionId, async ({ body, ack }) => {
        try {
            const options = await birthdayManager.personOptions(body.value || '')
            await ack({ options })
        } catch (e) {
            console.error("Erreur recherche anniversaire:", e)
            await ack({ options: [] })
        }
    })
}

(async() => {
    const port = process.env.PORT || 3000
    await app.start(port)
    console.log(`⚡️ Slack Bolt app is running on port ${port}!`)

    cron.schedule('0 10 * * *', async () => {
        console.log('Vérification des anniversaires...')
        await birthdayManager.checkAndSendBirthdays()
    }, {
        timezone: "Europe/Paris"
    })
    console.log('📅 Cron job d\'anniversaires configuré pour 10h (Europe/Paris)')
})();