chrome.runtime.onMessage.addListener((message) => {
  if (message.type !== 'beep') return;
  const audio = new AudioContext();
  for (let i = 0; i < 6; i++) {
    const osc = audio.createOscillator();
    osc.frequency.value = i % 2 ? 660 : 990;
    osc.connect(audio.destination);
    osc.start(audio.currentTime + i * 0.25);
    osc.stop(audio.currentTime + i * 0.25 + 0.2);
  }
});
