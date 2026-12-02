function deadlineError() {
  return Object.assign(new Error('Se ha agotado el tiempo para calcular rutas.'), {
    status: 504,
    code: 'route_deadline'
  });
}

async function beforeDeadline(work, remainingMs) {
  const ms = remainingMs();
  if (ms <= 0) throw deadlineError();
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(deadlineError()), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { beforeDeadline, deadlineError };
