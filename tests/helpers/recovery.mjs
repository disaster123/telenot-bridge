// Publisher and transport fixtures can model ioBroker's exact retained read.
export function recoveryReader(receive) {
    return {
        close() {},
        async subscribe(topic) {
            receive(topic, '', {retain: true, qos: 1})
            return true
        },
    }
}
