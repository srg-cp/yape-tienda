# Compila la APK sin instalar Android Studio:
#   docker build --target export --output type=local,dest=./apk android/
# Resultado: ./apk/yape-listener.apk
FROM eclipse-temurin:17-jdk AS build
ENV ANDROID_HOME=/opt/android-sdk ANDROID_SDK_ROOT=/opt/android-sdk
RUN apt-get update && apt-get install -y --no-install-recommends unzip wget && rm -rf /var/lib/apt/lists/*
RUN mkdir -p $ANDROID_HOME/cmdline-tools && cd /tmp \
 && wget -q https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip -O tools.zip \
 && unzip -q tools.zip -d $ANDROID_HOME/cmdline-tools \
 && mv $ANDROID_HOME/cmdline-tools/cmdline-tools $ANDROID_HOME/cmdline-tools/latest && rm tools.zip
ENV PATH=$PATH:$ANDROID_HOME/cmdline-tools/latest/bin
RUN yes | sdkmanager --licenses > /dev/null && sdkmanager "platforms;android-35" "build-tools;35.0.0" "platform-tools" > /dev/null
WORKDIR /src
COPY . .
RUN chmod +x gradlew && ./gradlew --no-daemon assembleDebug

FROM scratch AS export
COPY --from=build /src/app/build/outputs/apk/debug/app-debug.apk /yape-listener.apk
