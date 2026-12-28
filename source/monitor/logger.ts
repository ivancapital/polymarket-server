import * as fs from 'fs';
import SimpleNodeLogger from 'simple-node-logger';

const LOG_DIRECTORY = './log';

fs.mkdir(LOG_DIRECTORY, { recursive: true }, error => {
  if (error) {
    console.log('log mkdir error!', error);
  }
});

const manager = SimpleNodeLogger.createLogManager();
const options = {
  errorEventName:'error',
  logDirectory: LOG_DIRECTORY, 
  fileNamePattern:'mpms-<DATE>.log',
  dateFormat:'YYYY.MM.DD',
  timestampFormat: 'YYYY-MM-DD HH:mm:ss',
};

manager.createRollingFileAppender(options);

export const logger = manager.createLogger();
