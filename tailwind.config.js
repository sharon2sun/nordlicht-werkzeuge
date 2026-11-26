/** @type {import('tailwindcss').Config} */
export default {
  content: ['./client/index.html', './client/src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#14212B',
        muted: '#5B6B78',
        line: '#D5DCE2',
        surface: '#F5F7F8',
        aurora: { DEFAULT: '#0E8F7E', dark: '#0A6F61', tint: '#E3F4F1' },
        reject: { DEFAULT: '#B3261E', tint: '#FBEAE8' },
        warn: { DEFAULT: '#8A5A00', tint: '#FFF3D6' },
      },
      fontFamily: {
        sans: ['system-ui', '-apple-system', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Consolas', 'monospace'],
      },
    },
  },
};