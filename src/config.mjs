import dotenv from 'dotenv'
import {URL} from 'node:url'

// Load the checkout's .env before any consumer evaluates configuration. Explicit
// process/container variables take precedence; an .env file is never required.
dotenv.config({path: new URL('../.env', import.meta.url)})

export function readConfig(env = process.env) {
    return {
        LogLevel: env.LOGLEVEL || 'debug',
        Connection: {
            panelTrafficTimeoutMs: Number(env.PANEL_TRAFFIC_TIMEOUT_MS || 60000),
            mqttConfig: {
                broker: env.MQTTHOST || 'mqtt://localhost',
                port: parseInt(env.MQTTPORT, 10) || 1883,
                username: env.MQTTUSER || '',
                password: env.MQTTPASSWORD || '',
                publishTopic: env.PUBLISHTOPIC || 'telenot/alarm',
                commandTopic: env.COMMANDTOPIC || 'telenot/alarm/command',
                stateTopic: env.STATETOPIC || 'telenot/alarm/state',
                use_json_payload: env.USE_JSON_PAYLOAD === 'true',
            },
            telnetConfig: {
                host: env.TELNETHOST || 'localhost',
                port: parseInt(env.TELNETPORT, 10) || 1234,
            },
            serialConfig: {
                path: env.SERIAL_TTY_PATH || '',
                baudRate: parseInt(env.SERIAL_BAUDRATE, 10) || 9600,
            },
        },
        // Preserve the previous optional command prefix without a local JS file.
        commandPrefix: env.COMMAND_SB_STATE_ON || '680909687301050200',
    }
}

export default readConfig()
