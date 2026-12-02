'''
<!DOCTYPE html>
<html lang="ru">
<head>
<style>
  body {
    background: #EEEEEE;
    display: flex;
    justify-content: center;
    align-items: center;
    height: 100vh;
    margin: 0;
    overflow: hidden;
    font-family: system-ui, -apple-system, sans-serif;
  }

  button {
    padding: 14px 28px;
    font-size: 18px;
    font-weight: 700;
    color: #181a24;
    background: linear-gradient(180deg, #ffe270, #f5a623);
    border: none;
    border-radius: 12px;
    box-shadow: 0 6px 0 #b87300, 0 12px 24px rgba(0, 0, 0, 0.45);
    cursor: pointer;
    transition: transform 0.1s ease;
  }

  button:active {
    transform: translateY(4px);
    box-shadow: 0 2px 0 #b87300, 0 6px 12px rgba(0, 0, 0, 0.4);
  }

  /* Объёмный значок очков с бликом и тенью */
  .reward-badge {
    position: fixed;
    pointer-events: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 7px 16px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 800;
    letter-spacing: 0.5px;
    color: #fff8dc;
    text-shadow: 0 2px 4px rgba(90, 45, 0, 0.85);
    background:
      radial-gradient(circle at 30% 25%, rgba(255, 255, 255, 0.65), transparent 45%),
      linear-gradient(145deg, #ffd43b, #e67700);
    border: 2px solid #ffe066;
    box-shadow:
      inset 0 2px 3px rgba(255, 255, 255, 0.7),
      inset 0 -3px 5px rgba(120, 53, 0, 0.55),
      0 10px 22px rgba(0, 0, 0, 0.45),
      0 0 18px rgba(255, 193, 7, 0.45);
    animation: expandAndFade 2.05s cubic-bezier(0.16, 1, 0.3, 1) forwards;
  }

  @keyframes expandAndFade {
    0% {
      transform: translate(-50%, -50%) scale(0.25);
      opacity: 0;
    }
    25% {
      transform: translate(-50%, calc(-50% - 32px)) scale(1.5);
      opacity: 1;
    }
    100% {
      /* В конце одновременно поднимается, увеличивается и тает */
      transform: translate(-50%, calc(-50% - 185px)) scale(2.5);
      opacity: 0;
    }
  }
</style>
</head>
<body>

<button id="doneBtn">Задание выполнено</button>

<script>
  const btn = document.getElementById('doneBtn');

  btn.addEventListener('click', (e) => {
    const x = e.clientX || window.innerWidth / 3;
    const y = e.clientY || window.innerHeight / 3;
    spawnExpandFadeReward(x, y, '+250');
  });

  function spawnExpandFadeReward(x, y, label) {
    const badge = document.createElement('div');
    badge.className = 'reward-badge';
    badge.textContent = label;
    badge.style.left = `${x}px`;
    badge.style.top = `${y - 30}px`;

    document.body.appendChild(badge);
    badge.addEventListener('animationend', () => badge.remove(), { once: true });
  }
</script>
</body>
</html>
'''