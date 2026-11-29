import {it, expect} from '@jest/globals'
import {readConfig} from '../src/config.mjs'
import {execFileSync} from 'node:child_process'
import {mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

it('preserves general defaults and ignores obsolete discovery flags', () => {
    const config = readConfig({NATIVE_DISCOVERY: 'false', DISCOVER: 'true', HOMEASSISTANT_AUTODISCOVERY: 'true', TELENOT_DISCOVERY: 'true'})
    expect(config).toEqual(readConfig({}))
    expect(config).toEqual({LogLevel: 'debug', commandPrefix: '680909687301050200', Connection: {
        panelTrafficTimeoutMs: 60000,
        mqttConfig: {broker: 'mqtt://localhost', port: 1883, username: '', password: '', publishTopic: 'telenot/alarm',
            commandTopic: 'telenot/alarm/command', stateTopic: 'telenot/alarm/state', use_json_payload: false},
        telnetConfig: {host: 'localhost', port: 1234}, serialConfig: {path: '', baudRate: 9600}}})
})

it('preserves environment names, numeric fallback and exact boolean semantics', () => {
    const c = readConfig({LOGLEVEL: 'warn', MQTTHOST: 'mqtt://broker', MQTTPORT: '2883', MQTTUSER: 'user', MQTTPASSWORD: 'anonymous',
        PUBLISHTOPIC: 'panel', COMMANDTOPIC: 'commands', STATETOPIC: 'state', USE_JSON_PAYLOAD: 'true',
        TELNETHOST: 'panel.test', TELNETPORT: '2345', SERIAL_TTY_PATH: '/dev/ttyTelenot', SERIAL_BAUDRATE: '19200',
        PANEL_TRAFFIC_TIMEOUT_MS: '45000', COMMAND_SB_STATE_ON: '680909687301050200'})
    expect(c.LogLevel).toBe('warn')
    expect(c.Connection).toMatchObject({panelTrafficTimeoutMs: 45000,
        mqttConfig: {broker: 'mqtt://broker', port: 2883, username: 'user', password: 'anonymous',
            publishTopic: 'panel', commandTopic: 'commands', stateTopic: 'state', use_json_payload: true},
        telnetConfig: {host: 'panel.test', port: 2345}, serialConfig: {path: '/dev/ttyTelenot', baudRate: 19200}})
    expect(readConfig({MQTTPORT: 'invalid', TELNETPORT: '0', SERIAL_BAUDRATE: '', USE_JSON_PAYLOAD: 'TRUE'}).Connection)
        .toMatchObject({mqttConfig: {port: 1883, use_json_payload: false}, telnetConfig: {port: 1234}, serialConfig: {baudRate: 9600}})
})

it('loads root .env before evaluation, preserves supplied values and does not use cwd .env', () => {
    const dir = mkdtempSync(join(tmpdir(), 'telenot-config-'))
    try {
        mkdirSync(join(dir, 'src'))
        const source = readFileSync(new URL('../src/config.mjs', import.meta.url), 'utf8')
            .replace("'dotenv'", JSON.stringify(new URL('../node_modules/dotenv/lib/main.js', import.meta.url).href))
        writeFileSync(join(dir, 'src/config.mjs'), source)
        writeFileSync(join(dir, '.env'), 'MQTTUSER=from-file\nMQTTHOST=mqtt://from-file\n')
        mkdirSync(join(dir, 'elsewhere'))
        writeFileSync(join(dir, 'elsewhere/.env'), 'MQTTUSER=wrong\n')
        const env = {...process.env, MQTTUSER: 'from-process'}
        delete env.MQTTHOST
        const output = execFileSync(process.execPath, ['--input-type=module', '-e',
            `import config from ${JSON.stringify(join(dir, 'src/config.mjs'))}; console.log(JSON.stringify(config))`],
            {cwd: join(dir, 'elsewhere'), env, encoding: 'utf8'})
        const config = JSON.parse(output)
        expect(config.Connection.mqttConfig.username).toBe('from-process')
        expect(config.Connection.mqttConfig.broker).toBe('mqtt://from-file')
    } finally {
        rmSync(dir, {recursive: true, force: true})
    }
})
