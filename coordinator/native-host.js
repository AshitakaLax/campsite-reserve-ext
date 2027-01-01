#!/usr/bin/env node
// Chrome launches this; it only relays frames between Chrome and the coordinator daemon.
import { connect } from 'node:net';
import { socketPath } from './paths.js';

const socket = connect(socketPath);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
process.stdin.on('end', () => process.exit(0));
