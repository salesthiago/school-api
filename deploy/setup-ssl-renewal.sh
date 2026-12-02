#!/usr/bin/env bash
# Configura a renovação AUTOMÁTICA do certificado SSL (Let's Encrypt / certbot)
# da API, e já renova agora se o certificado estiver vencido ou perto de vencer.
#
# Funciona em Amazon Linux 2023 (dnf) e Ubuntu (apt).
#
# Uso (na instância, com sudo):
#   chmod +x setup-ssl-renewal.sh
#   sudo ./setup-ssl-renewal.sh                       # domínio padrão
#   sudo DOMAIN=outro.dominio.com ./setup-ssl-renewal.sh
#
# Idempotente: pode rodar de novo quantas vezes quiser.
#
# O que ele faz:
#   1. Garante que o certbot + plugin do nginx estão instalados.
#   2. Cria um hook que recarrega o nginx sempre que o certificado for renovado.
#   3. Se o certificado foi emitido em modo "standalone", adiciona hooks que
#      param/sobem o nginx durante a renovação (senão a porta 80 fica ocupada).
#   4. Cria um timer do systemd que roda `certbot renew` 2x por dia
#      (o certbot só renova de fato quando faltam < 30 dias).
#   5. Renova agora (se necessário) e testa com --dry-run.
#
# Pré-requisito: porta 80 aberta no firewall do Lightsail (aba Networking).
# O Let's Encrypt valida o domínio por HTTP na porta 80.

set -euo pipefail

DOMAIN="${DOMAIN:-api-school.godprovider.com.br}"
LE_DIR="/etc/letsencrypt"
HOOKS_DIR="${LE_DIR}/renewal-hooks"
VENV_DIR="/opt/certbot"

if [ "$(id -u)" -ne 0 ]; then
  echo "Rode como root: sudo $0" >&2
  exit 1
fi

log() { echo -e "\n==> $*"; }

# ---------------------------------------------------------------------------
# 1. certbot
# ---------------------------------------------------------------------------
install_certbot_venv() {
  # Método oficial do certbot para distros sem pacote/snap: venv do Python.
  log "Instalando certbot via pip em ${VENV_DIR}"
  if command -v dnf >/dev/null; then
    dnf install -y python3 augeas-libs
  else
    apt-get install -y python3 python3-venv libaugeas0
  fi
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip
  "$VENV_DIR/bin/pip" install certbot certbot-nginx
  ln -sf "$VENV_DIR/bin/certbot" /usr/bin/certbot
}

log "Verificando certbot"
if command -v certbot >/dev/null; then
  echo "certbot encontrado: $(command -v certbot) ($(certbot --version 2>&1))"
  # Garante o plugin do nginx (necessário se o certificado foi emitido com --nginx)
  if ! certbot plugins 2>/dev/null | grep -q '^\* nginx'; then
    log "Instalando plugin nginx do certbot"
    if [ -x "$VENV_DIR/bin/pip" ]; then
      "$VENV_DIR/bin/pip" install certbot-nginx
    elif command -v dnf >/dev/null; then
      dnf install -y python3-certbot-nginx || echo "AVISO: não foi possível instalar python3-certbot-nginx via dnf"
    else
      apt-get install -y python3-certbot-nginx
    fi
  fi
else
  if command -v dnf >/dev/null; then
    dnf install -y certbot python3-certbot-nginx || install_certbot_venv
  else
    apt-get update -y && apt-get install -y certbot python3-certbot-nginx || install_certbot_venv
  fi
fi

CERTBOT_BIN="$(command -v certbot)"

if [ ! -f "${LE_DIR}/renewal/${DOMAIN}.conf" ]; then
  cat >&2 <<EOF

ERRO: não existe certificado para ${DOMAIN} em ${LE_DIR}/renewal/.
Certificados encontrados:
$(ls "${LE_DIR}/renewal/" 2>/dev/null || echo "  (nenhum)")

Se ainda não existe certificado, emita um primeiro:
  sudo certbot --nginx -d ${DOMAIN}
e depois rode este script de novo.
EOF
  exit 1
fi

# ---------------------------------------------------------------------------
# 2/3. Hooks
# ---------------------------------------------------------------------------
mkdir -p "${HOOKS_DIR}/deploy" "${HOOKS_DIR}/pre" "${HOOKS_DIR}/post"

log "Criando hook de deploy (recarrega o nginx após renovar)"
cat > "${HOOKS_DIR}/deploy/reload-nginx.sh" <<'EOF'
#!/usr/bin/env bash
# Executado pelo certbot SOMENTE quando um certificado é de fato renovado.
nginx -t && systemctl reload nginx
EOF
chmod +x "${HOOKS_DIR}/deploy/reload-nginx.sh"

AUTHENTICATOR="$(grep -E '^\s*authenticator\s*=' "${LE_DIR}/renewal/${DOMAIN}.conf" | awk -F= '{gsub(/ /,"",$2); print $2}')"
echo "Método de validação do certificado: ${AUTHENTICATOR:-desconhecido}"

if [ "$AUTHENTICATOR" = "standalone" ]; then
  log "Certificado em modo standalone: adicionando hooks para parar/subir o nginx"
  cat > "${HOOKS_DIR}/pre/stop-nginx.sh" <<'EOF'
#!/usr/bin/env bash
systemctl stop nginx
EOF
  cat > "${HOOKS_DIR}/post/start-nginx.sh" <<'EOF'
#!/usr/bin/env bash
systemctl start nginx
EOF
  chmod +x "${HOOKS_DIR}/pre/stop-nginx.sh" "${HOOKS_DIR}/post/start-nginx.sh"
else
  rm -f "${HOOKS_DIR}/pre/stop-nginx.sh" "${HOOKS_DIR}/post/start-nginx.sh"
fi

# ---------------------------------------------------------------------------
# 4. Timer do systemd
# ---------------------------------------------------------------------------
log "Configurando timer do systemd (2x por dia)"

# Desativa timers/crons antigos do certbot para não rodar em duplicidade.
for t in certbot-renew.timer certbot.timer snap.certbot.renew.timer; do
  if systemctl list-unit-files "$t" >/dev/null 2>&1 && systemctl is-enabled "$t" >/dev/null 2>&1; then
    echo "Desativando timer antigo: $t"
    systemctl disable --now "$t" || true
  fi
done
rm -f /etc/cron.d/certbot

cat > /etc/systemd/system/certbot-auto-renew.service <<EOF
[Unit]
Description=Renovação automática dos certificados Let's Encrypt
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
ExecStart=${CERTBOT_BIN} renew --quiet --no-random-sleep-on-renew
EOF

cat > /etc/systemd/system/certbot-auto-renew.timer <<'EOF'
[Unit]
Description=Roda certbot renew duas vezes por dia

[Timer]
OnCalendar=*-*-* 03,15:00:00
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now certbot-auto-renew.timer

# ---------------------------------------------------------------------------
# 5. Renovar agora (se precisar) e testar
# ---------------------------------------------------------------------------
log "Renovando agora (só renova se faltar < 30 dias ou já tiver vencido)"
"$CERTBOT_BIN" renew --no-random-sleep-on-renew

log "Testando renovação (dry-run, não altera nada)"
"$CERTBOT_BIN" renew --dry-run --no-random-sleep-on-renew

log "Certificado atual servido pelo nginx"
echo | openssl s_client -connect 127.0.0.1:443 -servername "$DOMAIN" 2>/dev/null \
  | openssl x509 -noout -subject -dates || echo "Não foi possível ler o certificado em 127.0.0.1:443"

log "Próxima execução do timer"
systemctl list-timers certbot-auto-renew.timer --no-pager

cat <<EOF

Pronto. A renovação agora é automática.

Comandos úteis:
  sudo certbot certificates                         # ver validade
  systemctl list-timers certbot-auto-renew.timer    # próxima execução
  sudo journalctl -u certbot-auto-renew.service     # log das renovações
  sudo certbot renew --dry-run                      # testar
EOF
