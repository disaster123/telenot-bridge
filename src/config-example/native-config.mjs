// Optional native-only configuration. Copy to src/config/config.mjs for a new
// installation; existing installations can keep their legacy configuration.
const publishTopic = process.env.PUBLISHTOPIC || 'telenot/alarm'

export default {
    LogLevel: process.env.LOGLEVEL || 'info',
    NativeDiscovery: process.env.NATIVE_DISCOVERY === 'true',
    Discover: process.env.DISCOVER === 'true',
    homeassistant_autodiscovery: process.env.HOMEASSISTANT_AUTODISCOVERY === 'true',
    Connection: {
        panelTrafficTimeoutMs: 60000,
        mqttConfig: {
            broker: process.env.MQTTHOST || 'mqtt://localhost',
            port: parseInt(process.env.MQTTPORT, 10) || 1883,
            username: process.env.MQTTUSER || '',
            password: process.env.MQTTPASSWORD || '',
            publishTopic,
            commandTopic: process.env.COMMANDTOPIC || 'telenot/alarm/command',
            stateTopic: process.env.STATETOPIC || 'telenot/alarm/state',
            statusTopic: 'telenot/alarm/status',
            diagnosticsTopic: 'telenot/alarm/diagnostics',
            use_json_payload: process.env.USE_JSON_PAYLOAD === 'true',
        },
        telnetConfig: {
            host: process.env.TELNETHOST || 'localhost',
            port: parseInt(process.env.TELNETPORT, 10) || 1234,
        },
        serialConfig: {
            path: process.env.SERIAL_TTY_PATH || '',
            baudRate: parseInt(process.env.SERIAL_BAUDRATE, 10) || 9600,
        },
    },
}
