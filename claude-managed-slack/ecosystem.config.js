module.exports = {
  apps: [
    {
      name: 'claude-managed-slack',
      script: './dist/app.js',
      cwd: process.cwd(),
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
      },
      log_file: './logs/combined.log',
      out_file: './logs/out.log',
      error_file: './logs/error.log',
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      merge_logs: false,
      kill_timeout: 5000,
      listen_timeout: 10000,
    },
  ],
};
